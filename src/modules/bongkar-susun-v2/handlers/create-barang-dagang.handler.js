const { sql, poolPromise } = require("../../../core/config/db");
const {
  generateNextCode,
} = require("../../../core/utils/sequence-code-helper");
const { badReq, conflict } = require("../../../core/utils/http-error");
const { formatYMD } = require("../../../core/shared/tutup-transaksi-guard");
const { detectCategory } = require("../bongkar-susun-v2-category-registry");
// Memecah label fisik jadi partial — helper yang sama dipakai penjualan &
// retur-v3 (konfigurasi `barangdagang`: BarangDagangPartial, prefix BO.).
const { createPartial } = require("../../../core/shared/label-partial.helper");
const {
  parseInputsPartial,
  resolveUsedQty,
} = require("../inputs-partial.helper");

const CATEGORY = "barangdagang";

// Qty barang dagang bertipe decimal(18,3).
const round3 = (n) => Math.round(Number(n) * 1000) / 1000;

/**
 * Bongkar susun label Barang Dagang (BD.): label input dibongkar, lalu disusun
 * ulang jadi label output baru dengan barang & supplier yang sama.
 * Qty (satuan label) wajib balance antara input yang dipakai dan output.
 */
exports.createBongkarSusunBarangDagang = async (payload, ctx) => {
  const { note, inputs, outputs, inputsPartial } = payload;
  const { actorId, actorUsername, requestId } = ctx;

  if (!Array.isArray(inputs) || inputs.length === 0) {
    throw badReq("inputs wajib berisi minimal 1 label");
  }
  if (!Array.isArray(outputs) || outputs.length === 0) {
    throw badReq("outputs wajib berisi minimal 1 output label");
  }

  for (const code of inputs) {
    if (detectCategory(code) !== "barangDagang") {
      throw badReq(`Label input ${code} bukan kategori barangDagang`);
    }
  }
  if (new Set(inputs).size !== inputs.length) {
    throw badReq("Label input tidak boleh duplikat");
  }

  for (let i = 0; i < outputs.length; i++) {
    const out = outputs[i];
    const idJenis = out.idJenis ?? out.idBarangDagang;
    if (!idJenis || !Number.isFinite(Number(idJenis)) || Number(idJenis) <= 0) {
      throw badReq(`outputs[${i}].idJenis wajib diisi`);
    }
    const qty = out.pcs ?? out.qty;
    if (qty == null || !Number.isFinite(Number(qty)) || Number(qty) <= 0) {
      throw badReq(`outputs[${i}].pcs wajib diisi dan lebih dari 0`);
    }
  }

  const partialMap = parseInputsPartial(inputsPartial, inputs);

  const pool = await poolPromise;
  const tx = new sql.Transaction(pool);

  try {
    await tx.begin(sql.ISOLATION_LEVEL.SERIALIZABLE);

    await new sql.Request(tx)
      .input("actorId", sql.Int, actorId)
      .input("rid", sql.NVarChar(64), requestId).query(`
        EXEC sys.sp_set_session_context @key=N'actor_id', @value=@actorId;
        EXEC sys.sp_set_session_context @key=N'request_id', @value=@rid;
      `);

    const inputCodesJson = JSON.stringify(inputs.map((c) => ({ code: c })));

    const inputDataRes = await new sql.Request(tx).input(
      "CodesJson",
      sql.NVarChar(sql.MAX),
      inputCodesJson,
    ).query(`
        SELECT
          b.NoBarangDagang,
          b.IdBarangDagang,
          b.IdSupplier,
          b.IsPartial,
          b.Blok,
          b.IdLokasi,
          ISNULL(b.Qty, 0) AS ParentQty,
          -- Sisa qty yang masih boleh dipakai: Qty parent - SUM(partial) bila
          -- label pernah dipecah. Angka yang dilihat operator saat scan = angka
          -- yang dipakai di sini.
          CASE
            WHEN ISNULL(b.IsPartial, 0) = 1 THEN
              CASE
                WHEN ISNULL(b.Qty, 0) - ISNULL(bp.TotalPartialQty, 0) < 0 THEN 0
                ELSE ISNULL(b.Qty, 0) - ISNULL(bp.TotalPartialQty, 0)
              END
            ELSE ISNULL(b.Qty, 0)
          END AS AvailableQty
        FROM dbo.BarangDagang b WITH (UPDLOCK, HOLDLOCK)
        LEFT JOIN (
          SELECT NoBarangDagang, SUM(ISNULL(Qty, 0)) AS TotalPartialQty
          FROM dbo.BarangDagangPartial WITH (UPDLOCK, HOLDLOCK)
          GROUP BY NoBarangDagang
        ) bp ON bp.NoBarangDagang = b.NoBarangDagang
        WHERE b.NoBarangDagang IN (
          SELECT j.code FROM OPENJSON(@CodesJson)
          WITH (code varchar(50) '$.code') AS j
        )
        AND b.DateUsage IS NULL
    `);

    if (inputDataRes.recordset.length !== inputs.length) {
      throw badReq(
        "Satu atau lebih label input tidak ditemukan atau sudah terpakai",
      );
    }

    for (const row of inputDataRes.recordset) {
      if (Number(row.AvailableQty || 0) <= 0) {
        throw badReq(
          `Label ${row.NoBarangDagang} sudah habis qty-nya (sisa 0), tidak bisa dibongkar susun`,
        );
      }
    }

    // Qty yang dipakai siklus ini per label: seluruh sisa, kecuali label yang
    // di-override inputsPartial (operator memakai sebagian). Label dengan
    // used < available menyisakan qty — tidak di-DateUsage.
    const usedByCode = new Map();
    for (const row of inputDataRes.recordset) {
      usedByCode.set(
        row.NoBarangDagang,
        round3(resolveUsedQty(partialMap, row.NoBarangDagang, row.AvailableQty)),
      );
    }
    const usedQtyOf = (row) => usedByCode.get(row.NoBarangDagang);

    const totalQtyInput = round3(
      inputDataRes.recordset.reduce((sum, row) => sum + usedQtyOf(row), 0),
    );

    const refRow = inputDataRes.recordset[0];
    const refIdBarang = Number(refRow.IdBarangDagang);
    const refIdSupplier = Number(refRow.IdSupplier);

    for (const row of inputDataRes.recordset) {
      if (Number(row.IdBarangDagang) !== refIdBarang) {
        throw badReq("Semua input barangDagang harus memiliki barang yang sama");
      }
      if (Number(row.IdSupplier) !== refIdSupplier) {
        throw badReq(
          "Semua input barangDagang harus berasal dari supplier yang sama",
        );
      }
    }

    let totalQtyOutput = 0;
    for (const out of outputs) {
      const k = Number(out.idJenis ?? out.idBarangDagang);
      if (k !== refIdBarang) {
        throw badReq(
          `outputs.idJenis harus sama dengan barang input (${refIdBarang})`,
        );
      }
      totalQtyOutput += Number(out.pcs ?? out.qty);
    }
    totalQtyOutput = round3(totalQtyOutput);

    if (Math.abs(totalQtyInput - totalQtyOutput) > 0.001) {
      throw badReq(
        `Total qty tidak balance: input=${totalQtyInput}, output=${totalQtyOutput}`,
      );
    }

    const genBg = () =>
      generateNextCode(tx, {
        tableName: "BongkarSusun_h",
        columnName: "NoBongkarSusun",
        prefix: "BG.",
        width: 10,
      });

    let noBongkarSusun = await genBg();
    const bgExist = await new sql.Request(tx)
      .input("No", sql.VarChar(50), noBongkarSusun)
      .query(
        `SELECT 1 FROM dbo.BongkarSusun_h WITH (UPDLOCK,HOLDLOCK) WHERE NoBongkarSusun=@No`,
      );
    if (bgExist.recordset.length > 0) {
      noBongkarSusun = await genBg();
      const bgExist2 = await new sql.Request(tx)
        .input("No", sql.VarChar(50), noBongkarSusun)
        .query(
          `SELECT 1 FROM dbo.BongkarSusun_h WITH (UPDLOCK,HOLDLOCK) WHERE NoBongkarSusun=@No`,
        );
      if (bgExist2.recordset.length > 0) {
        throw conflict("Gagal generate NoBongkarSusun unik, coba lagi");
      }
    }

    const nowDate = new Date();
    await new sql.Request(tx)
      .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
      .input("Tanggal", sql.DateTime, nowDate)
      .input("IdUsername", sql.Int, actorId)
      .input("Note", sql.NVarChar(500), note || null).query(`
        INSERT INTO dbo.BongkarSusun_h (NoBongkarSusun, Tanggal, IdUsername, Note)
        VALUES (@NoBongkarSusun, @Tanggal, @IdUsername, @Note)
      `);

    // Tabel input hanya menyimpan labelnya. Qty yang terpakai + kode partial
    // dicatat di BongkarSusunInputBarangDagangPartial (pola barangJadi/reject).
    // Baris BarangDagangPartial dibuat untuk label yang SUDAH pernah dipecah
    // dan label utuh yang hanya dipakai SEBAGIAN. Label utuh yang dipakai
    // penuh TIDAK dapat baris partial.
    const createdPartials = [];
    const partialLabelCodes = new Set();

    for (const row of inputDataRes.recordset) {
      const availableQty = Number(row.AvailableQty || 0);
      const parentQty = Number(row.ParentQty || 0);
      const usedQty = usedQtyOf(row);
      const wasPartial = parentQty > availableQty;

      if (wasPartial || usedQty < availableQty) {
        const noPartial = await createPartial(
          tx,
          CATEGORY,
          row.NoBarangDagang,
          usedQty,
        );

        await new sql.Request(tx)
          .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
          .input("NoBarangDagangPartial", sql.VarChar(50), noPartial).query(`
            INSERT INTO dbo.BongkarSusunInputBarangDagangPartial (NoBongkarSusun, NoBarangDagangPartial)
            VALUES (@NoBongkarSusun, @NoBarangDagangPartial)
          `);

        partialLabelCodes.add(row.NoBarangDagang);
        createdPartials.push({
          labelCode: row.NoBarangDagang,
          noPartial,
          qty: usedQty,
          totalQty: parentQty,
        });
      }
    }

    // Hanya label yang dipakai penuh (tanpa baris partial) yang masuk sini.
    const fullInputCodes = inputs.filter((c) => !partialLabelCodes.has(c));
    if (fullInputCodes.length > 0) {
      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .input(
          "CodesJson",
          sql.NVarChar(sql.MAX),
          JSON.stringify(fullInputCodes.map((c) => ({ code: c }))),
        ).query(`
          INSERT INTO dbo.BongkarSusunInputBarangDagang (NoBongkarSusun, NoBarangDagang)
          SELECT @NoBongkarSusun, j.code
          FROM OPENJSON(@CodesJson)
          WITH (code varchar(50) '$.code') AS j
        `);
    }

    // Label yang sisa qty-nya habis terpakai ditandai terpakai. Label dengan
    // sisa tersisa TIDAK — masih bisa dipakai siklus berikutnya.
    const fullyUsedCodes = inputDataRes.recordset
      .filter((row) => usedQtyOf(row) >= Number(row.AvailableQty || 0))
      .map((row) => ({ code: row.NoBarangDagang }));
    if (fullyUsedCodes.length > 0) {
      await new sql.Request(tx)
        .input("Tanggal", sql.Date, nowDate)
        .input("CodesJson", sql.NVarChar(sql.MAX), JSON.stringify(fullyUsedCodes))
        .query(`
          UPDATE dbo.BarangDagang
          SET DateUsage = @Tanggal
          WHERE NoBarangDagang IN (
            SELECT j.code FROM OPENJSON(@CodesJson)
            WITH (code varchar(50) '$.code') AS j
          )
          AND DateUsage IS NULL
        `);
    }

    const createdOutputs = [];

    for (const out of outputs) {
      const genBd = () =>
        generateNextCode(tx, {
          tableName: "BarangDagang",
          columnName: "NoBarangDagang",
          prefix: "BD.",
          width: 10,
        });

      let newNo = await genBd();
      const exist = await new sql.Request(tx)
        .input("No", sql.VarChar(50), newNo)
        .query(
          `SELECT 1 FROM dbo.BarangDagang WITH (UPDLOCK,HOLDLOCK) WHERE NoBarangDagang=@No`,
        );
      if (exist.recordset.length > 0) {
        newNo = await genBd();
        const exist2 = await new sql.Request(tx)
          .input("No", sql.VarChar(50), newNo)
          .query(
            `SELECT 1 FROM dbo.BarangDagang WITH (UPDLOCK,HOLDLOCK) WHERE NoBarangDagang=@No`,
          );
        if (exist2.recordset.length > 0) {
          throw conflict("Gagal generate NoBarangDagang unik, coba lagi");
        }
      }

      const outQty = round3(Number(out.pcs ?? out.qty));

      await new sql.Request(tx)
        .input("NoBarangDagang", sql.VarChar(50), newNo)
        .input("IdSupplier", sql.Int, refIdSupplier)
        .input("IdBarangDagang", sql.Int, refIdBarang)
        .input("Qty", sql.Decimal(18, 3), outQty)
        .input("CreateBy", sql.VarChar(100), actorUsername)
        .input("Blok", sql.VarChar(50), refRow.Blok ?? null)
        .input("IdLokasi", sql.Int, refRow.IdLokasi ?? null).query(`
          INSERT INTO dbo.BarangDagang (
            NoBarangDagang, IdSupplier, IdBarangDagang, Qty, Keterangan,
            IsPartial, DateUsage, CreateBy, CreatedAt, Blok, IdLokasi
          )
          VALUES (
            @NoBarangDagang, @IdSupplier, @IdBarangDagang, @Qty, NULL,
            0, NULL, @CreateBy, GETDATE(), @Blok, @IdLokasi
          )
        `);

      await new sql.Request(tx)
        .input("NoBongkarSusun", sql.VarChar(50), noBongkarSusun)
        .input("NoBarangDagang", sql.VarChar(50), newNo).query(`
          INSERT INTO dbo.BongkarSusunOutputBarangDagang (NoBongkarSusun, NoBarangDagang)
          VALUES (@NoBongkarSusun, @NoBarangDagang)
        `);

      createdOutputs.push({
        noBarangDagang: newNo,
        idJenis: refIdBarang,
        pcs: outQty,
      });
    }

    await tx.commit();

    return {
      noBongkarSusun,
      tanggal: formatYMD(nowDate),
      category: "barangDagang",
      totalQtyInput,
      totalQtyOutput,
      inputs,
      outputs: createdOutputs,
      partials: createdPartials,
      audit: { actorId, requestId },
    };
  } catch (e) {
    try {
      await tx.rollback();
    } catch (_) {}
    throw e;
  }
};
