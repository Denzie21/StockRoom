import express, {
  Router,
  type Request,
  type Response,
  type NextFunction
} from "express";

import { env } from "../config/env";

import {
  requireAuth,
  getAuthContext
} from "../middleware/auth.middleware";

import {
  getClientImportPlanningPolicy,
  ClientImportManifestError
} from "../services/client-import-manifest.service";

import {
  readClientImportWorkbook,
  type WorkbookOptions
} from "../services/client-import-workbook.service";

import {
  planMappedClientImport,
  type ApprovedWorkbookMapping
} from "../services/client-import-mapping.service";

import {
  registerApprovedWorkbook
} from "../services/client-import-registration.service";

export const clientImportWorkbookRoutes = Router();

const CONTENT_TYPE =
  "application/vnd.stockroom.import+json";

const MAX_WORKBOOK_BYTES = 1_000_000;

function invalid(): never {
  throw new ClientImportManifestError(
    "INVALID_INPUT",
    "Invalid workbook request"
  );
}

function object(value: unknown): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value)
  ) {
    return invalid();
  }

  return value as Record<string, unknown>;
}

function keys(
  value: Record<string, unknown>,
  expected: string[]
): void {
  if (
    Object.keys(value).sort().join(",") !==
    [...expected].sort().join(",")
  ) {
    invalid();
  }
}

function principal(res: Response) {
  const { user } = getAuthContext(res);

  return {
    companyId: user.companyId,
    actorId: user.id
  };
}

function fail(error: unknown, res: Response): void {
  if (error instanceof ClientImportManifestError) {
    const statuses = {
      INVALID_INPUT: 400,
      FORBIDDEN: 403,
      NOT_FOUND: 404,
      CONFLICT: 409
    } as const;

    res.status(statuses[error.code]).json({
      error: "Import workbook request refused",
      code: error.code
    });

    return;
  }

  console.error("Workbook management request failed");

  res.status(500).json({
    error: "Internal server error"
  });
}

function decodeWorkbook(value: unknown): Buffer {
  if (
    typeof value !== "string" ||
    !value.length ||
    value.length > 1_333_336 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return invalid();
  }

  const bytes = Buffer.from(value, "base64");

  if (
    !bytes.length ||
    bytes.length > MAX_WORKBOOK_BYTES ||
    bytes.toString("base64") !== value
  ) {
    return invalid();
  }

  return bytes;
}

function workbookOptions(value: unknown): WorkbookOptions {
  const input = object(value);

  keys(input, ["sheetName", "headers"]);

  if (
    typeof input.sheetName !== "string" ||
    !Array.isArray(input.headers) ||
    input.headers.some(h => typeof h !== "string")
  ) {
    return invalid();
  }

  return {
    sheetName: input.sheetName,
    headers: input.headers as string[]
  };
}

function mappingOptions(
  value: unknown
): ApprovedWorkbookMapping {
  const input = object(value);

  keys(input, [
    "sourceSha256",
    "mappingVersion",
    "sites",
    "decisions"
  ]);

  if (
    typeof input.sourceSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(input.sourceSha256) ||
    typeof input.mappingVersion !== "string" ||
    !Array.isArray(input.sites) ||
    input.sites.length < 1 ||
    input.sites.length > 128 ||
    !Array.isArray(input.decisions) ||
    input.decisions.length > 20000
  ) {
    return invalid();
  }

  for (const entry of input.sites) {
    const site = object(entry);

    keys(site, ["sourceColumn", "siteCode"]);

    if (
      typeof site.sourceColumn !== "string" ||
      typeof site.siteCode !== "string"
    ) {
      return invalid();
    }
  }

  for (const entry of input.decisions) {
    const decision = object(entry);

    if (decision.action === "exclude") {
      keys(decision, ["rowNumber", "action", "reason"]);
    } else if (decision.action === "include") {
      keys(decision, [
        "rowNumber",
        "action",
        "product",
        "balances",
        "corrections"
      ]);

      object(decision.product);

      if (
        !Array.isArray(decision.balances) ||
        !Array.isArray(decision.corrections)
      ) {
        return invalid();
      }

      for (const entry of decision.balances) {
        const balance = object(entry);

        keys(balance,
          Object.hasOwn(balance, "pieceCount")
            ? ["siteCode", "unitCode", "pieceCount"]
            : ["siteCode", "unitCode"]
        );
      }
    } else {
      return invalid();
    }
  }

  // Existing mapping and preview services perform
  // full domain validation of these decision fields.
  return input as unknown as ApprovedWorkbookMapping;
}

async function authorizeUpload(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    if (env.NODE_ENV !== "test" &&
        env.NODE_ENV !== "development") {
      res.status(503).json({
        code: "WORKBOOK_API_DISABLED",
        error: "Workbook management is disabled"
      });

      return;
    }

    // Recheck administrator permissions before parsing.
    await getClientImportPlanningPolicy(
      principal(res),
      [],
      1
    );

    if (!req.is(CONTENT_TYPE)) {
      res.status(415).json({
        error: "Unsupported workbook content type"
      });

      return;
    }

    next();
  } catch (error) {
    fail(error, res);
  }
}

const parseBody = express.json({
  type: CONTENT_TYPE,
  limit: 2_000_000,
  inflate: false,
  strict: true
});

let busy = false;

async function prepare(
  body: unknown,
  res: Response,
  registration: boolean
) {
  const input = object(body);

  const expected = [
    "workbookBase64",
    "workbook",
    "mapping",
    "maxRowsPerBatch"
  ];

  keys(input, registration
    ? [...expected, "expectedPlanSha256"]
    : expected
  );

  const mapping = mappingOptions(input.mapping);

  if (typeof input.maxRowsPerBatch !== "number") {
    return invalid();
  }

  const policy = await getClientImportPlanningPolicy(
    principal(res),
    mapping.sites.map(site => site.siteCode),
    input.maxRowsPerBatch
  );

  return {
    bytes: decodeWorkbook(input.workbookBase64),
    workbook: workbookOptions(input.workbook),
    mapping,
    policy,
    expectedPlanSha256: input.expectedPlanSha256
  };
}

clientImportWorkbookRoutes.post(
  ["/inspect", "/preview", "/register"],
  requireAuth,
  authorizeUpload,
  parseBody,
  async (req, res): Promise<void> => {
    if (busy) {
      res.setHeader("Retry-After", "5");

      res.status(429).json({
        error: "Workbook processing is busy"
      });

      return;
    }

    busy = true;

    try {
      if (req.path === "/inspect") {
        const body = object(req.body);

        keys(body, ["workbookBase64", "workbook"]);

        let source;

        try {
          source = await readClientImportWorkbook(
            decodeWorkbook(body.workbookBase64),
            workbookOptions(body.workbook)
          );
        } catch {
          return invalid();
        }

        await getClientImportPlanningPolicy(
          principal(res), [], 1
        );

        res.status(200).json({source});

        return;
      }

      const registration = req.path === "/register";

      const input = await prepare(
        req.body,
        res,
        registration
      );

      let planned;

      try {
        const source = await readClientImportWorkbook(
          input.bytes,
          {
            ...input.workbook,
            expectedSourceSha256:
              input.mapping.sourceSha256
          }
        );

        planned = planMappedClientImport(
          source,
          input.mapping,
          input.policy
        );
      } catch {
        return invalid();
      }

      if (!registration) {
        const currentPolicy =
          await getClientImportPlanningPolicy(
            principal(res),
            input.mapping.sites.map(s => s.siteCode),
            input.policy.maxRowsPerBatch
          );

        if (
          currentPolicy.activeSiteCount !==
          input.policy.activeSiteCount
        ) {
          throw new ClientImportManifestError(
            "CONFLICT",
            "Site policy changed during preview"
          );
        }

        res.status(200).json({
          sourceSha256: planned.plan.sourceSha256,
          planSha256: planned.plan.planSha256,
          preview: planned.plan.preview,
          totalBatches: planned.plan.batches.length,
          exclusions: planned.exclusions
        });

        return;
      }

      if (
        typeof input.expectedPlanSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(input.expectedPlanSha256)
      ) {
        return invalid();
      }

      if (
        input.expectedPlanSha256 !== planned.plan.planSha256
      ) {
        throw new ClientImportManifestError(
          "CONFLICT",
          "Approved plan fingerprint mismatch"
        );
      }

      const result = await registerApprovedWorkbook(
        principal(res),
        {
          bytes: input.bytes,
          workbook: input.workbook,
          mapping: input.mapping,
          policy: input.policy,
          expectedPlanSha256: input.expectedPlanSha256
        }
      );

      res.status(
        result.registration.replayed ? 200 : 201
      ).json(result);

    } catch (error) {
      fail(error, res);
    } finally {
      busy = false;
    }
  }
);

clientImportWorkbookRoutes.use(
  (
    error: unknown,
    _req: Request,
    res: Response,
    next: NextFunction
  ) => {
    if (res.headersSent) {
      next(error);
      return;
    }

    const status = (
      error as {status?:number}
    )?.status;

    if (status === 413 ||
        status === 415 ||
        status === 400) {
      res.status(status).json({
        error: "Invalid workbook request body"
      });

      return;
    }

    fail(error, res);
  }
);