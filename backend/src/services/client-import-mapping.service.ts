import type {
  WorkbookSource
} from "./client-import-workbook.service";

import type {
  PreviewProduct
} from "./client-import-preview.service";

import {
  planClientImport,
  type ImportPlanRequest,
  type ImportPlanOptions,
  type ClientImportPlan
} from "./client-import-plan.service";

export type ApprovedSiteMapping = {
  sourceColumn: string;
  siteCode: string;
};

export type ApprovedBalanceDecision = {
  siteCode: string;
  unitCode: string;
  pieceCount?: string;
};

export type ApprovedRowDecision =
  | {
      rowNumber: number;
      action: "exclude";
      reason: string;
    }
  | {
      rowNumber: number;
      action: "include";
      product: PreviewProduct;
      balances: ApprovedBalanceDecision[];
      corrections: string[];
    };

export type ApprovedWorkbookMapping = {
  sourceSha256: string;
  mappingVersion: string;
  sites: ApprovedSiteMapping[];
  decisions: ApprovedRowDecision[];
};

export type MappedWorkbook = {
  request: ImportPlanRequest;
  exclusions: Array<{
    rowNumber: number;
    reason: string;
  }>;
};

function fail(message: string): never {
  throw new Error(`Invalid approved workbook mapping: ${message}`);
}

function validText(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value !== value.trim() ||
    value.length > 1000 ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    fail(`Invalid ${label}`);
  }

  return value as string;
}

export function mapClientImportWorkbook(
  source: WorkbookSource,
  mapping: ApprovedWorkbookMapping
): MappedWorkbook {
  if (
    !/^[a-f0-9]{64}$/.test(source.sourceSha256) ||
    source.sourceSha256 !== mapping.sourceSha256
  ) {
    fail("Source fingerprint mismatch");
  }

  const mappingVersion = validText(
    mapping.mappingVersion,
    "mapping version"
  );

  if (
    source.rowCount !== source.rows.length ||
    new Set(source.headers).size !== source.headers.length
  ) {
    fail("Invalid workbook source structure");
  }

  if (!Array.isArray(mapping.sites) || !mapping.sites.length) {
    fail("Explicit site mappings required");
  }

  const siteCodes = new Set<string>();
  const columns = new Set<string>();

  for (const site of mapping.sites) {
    const code = validText(site.siteCode, "site code");
    const column = validText(site.sourceColumn, "source column");

    if (!source.headers.includes(column)) {
      fail(`Unknown source column: ${column}`);
    }

    if (siteCodes.has(code) || columns.has(column)) {
      fail("Duplicate or ambiguous site mapping");
    }

    siteCodes.add(code);
    columns.add(column);
  }

  const sourceNumbers = new Set<number>();

  for (const row of source.rows) {
    if (
      !Number.isSafeInteger(row.rowNumber) ||
      row.rowNumber < 2 ||
      sourceNumbers.has(row.rowNumber)
    ) {
      fail("Invalid or duplicate source row");
    }

    sourceNumbers.add(row.rowNumber);
  }

  if (!Array.isArray(mapping.decisions)) {
    fail("Explicit source row decisions required");
  }

  const decisions = new Map<number, ApprovedRowDecision>();

  for (const decision of mapping.decisions) {
    if (
      !sourceNumbers.has(decision.rowNumber) ||
      decisions.has(decision.rowNumber)
    ) {
      fail("Unknown or duplicate row decision");
    }

    decisions.set(decision.rowNumber, decision);
  }

  if (decisions.size !== source.rows.length) {
    fail("Every source row requires an explicit decision");
  }

  const exclusions: MappedWorkbook["exclusions"] = [];

  const rows = source.rows.map(row => {
    const decision = decisions.get(row.rowNumber)!;

    const sourceEvidence = {
      sheetName: source.sheetName,
      cells: { ...row.cells },
      numericText: { ...row.numericText }
    };

    if (decision.action === "exclude") {
      const reason = validText(
        decision.reason,
        "exclusion reason"
      );

      exclusions.push({
        rowNumber: row.rowNumber,
        reason
      });

      return {
        rowNumber: row.rowNumber,
        product: null,
        balances: [],
        corrections: [],
        exclusionReason: reason,
        sourceEvidence
      };
    }

    if (decision.action !== "include") {
      fail(`Unknown action at row ${row.rowNumber}`);
    }

    if (
      !decision.product ||
      !Array.isArray(decision.balances) ||
      !Array.isArray(decision.corrections)
    ) {
      fail(`Incomplete approval at row ${row.rowNumber}`);
    }

    const approvedBalances =
      new Map<string, ApprovedBalanceDecision>();

    for (const balance of decision.balances) {
      if (
        !siteCodes.has(balance.siteCode) ||
        approvedBalances.has(balance.siteCode)
      ) {
        fail(`Invalid balance approval at row ${row.rowNumber}`);
      }

      approvedBalances.set(balance.siteCode, balance);
    }

    if (approvedBalances.size !== siteCodes.size) {
      fail(`Incomplete site approval at row ${row.rowNumber}`);
    }

    const balances = mapping.sites.map(site => {
      const approved = approvedBalances.get(site.siteCode)!;
      const raw = row.cells[site.sourceColumn];

      let quantity: string;

      if (typeof raw === "number") {
        const numericEvidence = row.numericText[site.sourceColumn];

        if (
          typeof numericEvidence !== "string" ||
          Number(numericEvidence) !== raw
        ) {
          fail(`Missing numeric evidence at row ${row.rowNumber}`);
        }

        quantity = numericEvidence;
      } else if (typeof raw === "string") {
        quantity = raw;
      } else {
        fail(`Blank quantity at row ${row.rowNumber}`);
      }

      if (!/^\d{1,18}(?:\.\d{1,12})?$/.test(quantity)) {
        fail(`Unapproved quantity at row ${row.rowNumber}`);
      }

      return {
        siteCode: site.siteCode,
        unitCode: validText(approved.unitCode, "quantity unit"),
        quantity,
        ...(approved.pieceCount !== undefined
          ? { pieceCount: approved.pieceCount }
          : {})
      };
    });

    return {
      rowNumber: row.rowNumber,
      product: decision.product,
      balances,
      corrections: decision.corrections.map(
        c => validText(c, "correction evidence")
      ),
      sourceEvidence
    };
  });

  return {
    request: {
      sourceSha256: source.sourceSha256,
      staging: {
        mappingVersion,
        siteCodes: [...siteCodes],
        rows
      }
    },
    exclusions
  };
}

export function planMappedClientImport(
  source: WorkbookSource,
  mapping: ApprovedWorkbookMapping,
  options: ImportPlanOptions
): {
  plan: ClientImportPlan;
  exclusions: MappedWorkbook["exclusions"];
} {
  const mapped = mapClientImportWorkbook(source, mapping);

  const plan = planClientImport(mapped.request, options);

  const explicitlyExcluded = new Set(
    mapped.exclusions.map(row => row.rowNumber)
  );

  for (const row of plan.preview.rows) {
    if (
      row.status === "excluded" &&
      !explicitlyExcluded.has(row.rowNumber)
    ) {
      fail(
        `Approved row ${row.rowNumber} failed preview: ` +
        row.reasons.join("; ")
      );
    }

    if (
      explicitlyExcluded.has(row.rowNumber) &&
      row.status !== "excluded"
    ) {
      fail(`Excluded row ${row.rowNumber} entered preview`);
    }
  }

  return {
    plan,
    exclusions: mapped.exclusions
  };
}