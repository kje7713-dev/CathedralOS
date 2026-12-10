import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import {
  type GenerationModelStore,
  SupabaseGenerationModelStore,
} from "../generate-story/_generation_models.ts";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

function corsResponse(body: string, init: ResponseInit = {}): Response {
  return new Response(body, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...(init.headers ?? {}),
    },
  });
}

interface HandlerDependencies {
  modelStore?: GenerationModelStore;
  authenticatedUserId?: string;
}

export async function handler(
  req: Request,
  deps: HandlerDependencies = {},
): Promise<Response> {
  const { modelStore, authenticatedUserId } = deps;
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (req.method !== "GET") {
    return corsResponse(
      JSON.stringify({ status: "failed", error: "Method not allowed" }),
      {
        status: 405,
      },
    );
  }

  const supabaseURL = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!supabaseURL || !serviceRoleKey) {
    return corsResponse(
      JSON.stringify({
        status: "failed",
        errorCode: "backend_config_missing",
        error: "Server configuration error",
      }),
      { status: 500 },
    );
  }

  if (!authenticatedUserId) {
    const authHeader = req.headers.get("Authorization");
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
    if (!authHeader || !supabaseAnonKey) {
      return corsResponse(
        JSON.stringify({
          status: "failed",
          errorCode: "unauthenticated",
          error: "Unauthorized",
        }),
        { status: 401 },
      );
    }

    const userClient = createClient(supabaseURL, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const {
      data: { user },
      error: authError,
    } = await userClient.auth.getUser();
    if (authError || !user) {
      return corsResponse(
        JSON.stringify({
          status: "failed",
          errorCode: "unauthenticated",
          error: "Unauthorized",
        }),
        { status: 401 },
      );
    }
  }

  const effectiveModelStore = modelStore ??
    new SupabaseGenerationModelStore(createClient(supabaseURL, serviceRoleKey));
  const models = await effectiveModelStore.listEnabledModels();
  const diagnostics = effectiveModelStore.getDiagnostics?.();
  const xai = diagnostics?.xai;
  const xaiEligibleModelIDs = models
    .filter((model) => model.provider === "xai")
    .map((model) => model.id);
  const functionVersion = Deno.env.get("DENO_DEPLOYMENT_ID") ??
    Deno.env.get("SUPABASE_FUNCTION_VERSION") ?? null;
  const status = diagnostics?.databaseStatus === "failed"
    ? "failed"
    : xai && xai.status !== "success"
    ? "partial"
    : "complete";
  if (xai) {
    console.log(
      "[generation-models]",
      JSON.stringify({
        provider: "xai",
        operation: "model_discovery",
        resultCategory: xai.status,
        httpStatus: xai.httpStatus,
        durationMs: xai.durationMs,
        cacheHit: xai.cacheHit,
        modelCount: xai.modelIDs.length,
        eligibleModelIDs: xaiEligibleModelIDs,
        functionVersion,
        correlationID: xai.correlationID,
      }),
    );
  }
  return corsResponse(
    JSON.stringify({
      status,
      models,
      providerAvailability: xai
        ? {
          xai: {
            status: xai.status,
            modelIDs: xai.modelIDs,
            checkedAt: xai.checkedAt,
            correlationID: xai.correlationID,
            failureCategory: xai.failureCategory,
            httpStatus: xai.httpStatus,
            durationMs: xai.durationMs,
            cacheHit: xai.cacheHit,
            eligibleModelIDs: xaiEligibleModelIDs,
            functionVersion,
          },
        }
        : undefined,
      ...(diagnostics?.databaseStatus === "failed"
        ? {
          diagnostics: {
            databaseStatus: "failed",
            failureCategory: diagnostics.databaseFailureCategory,
          },
        }
        : {}),
    }),
    {
      status: 200,
    },
  );
}

Deno.serve((req) => handler(req));
