import { serve } from "https://deno.land/std@0.224.0/http/server.ts";
import {
  createClient,
  type SupabaseClient,
} from "https://esm.sh/@supabase/supabase-js@2.45.0";
import { createAppleClientSecret } from "../_shared/apple_client_secret.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") ?? "";
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ??
  "";
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

function isStoragePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 &&
    !value.startsWith("http://") && !value.startsWith("https://") &&
    !value.includes("..") && !value.startsWith("/");
}

function isOwnedStoragePath(
  value: unknown,
  prefixes: readonly string[],
): value is string {
  return isStoragePath(value) && prefixes.some((prefix) =>
    value === prefix || value.startsWith(`${prefix}/`)
  );
}

async function removeObjects(
  adminClient: SupabaseClient,
  bucket: string,
  paths: string[],
): Promise<void> {
  const uniquePaths = [...new Set(paths.filter(isStoragePath))];
  if (uniquePaths.length === 0) return;
  for (let offset = 0; offset < uniquePaths.length; offset += 100) {
    const { error } = await adminClient.storage.from(bucket).remove(
      uniquePaths.slice(offset, offset + 100),
    );
    if (error) throw new Error(`storage_cleanup_failed:${bucket}`);
  }
}

async function markAccountDeletion(
  adminClient: SupabaseClient,
  userId: string,
): Promise<void> {
  const { error } = await adminClient.from("account_deletion_fences").upsert({
    user_id: userId,
    created_at: new Date().toISOString(),
  }, { onConflict: "user_id" });
  if (error) throw new Error("account_deletion_fence_failed");
}

async function collectOwnedArtifacts(
  adminClient: SupabaseClient,
  userId: string,
): Promise<
  {
    exports: string[];
    covers: string[];
    sharedImages: string[];
    tempExports: string[];
    outlineIds: string[];
  }
> {
  const fetchOwnedRows = async (
    table: string,
    columns: string,
    ownerColumn: string,
    errorCode: string,
  ): Promise<Record<string, unknown>[]> => {
    const rows: Record<string, unknown>[] = [];
    for (let offset = 0;; offset += 1000) {
      const { data, error } = await adminClient
        .from(table)
        .select(columns)
        .eq(ownerColumn, userId)
        .range(offset, offset + 999);
      if (error) throw new Error(errorCode);
      rows.push(...((data ?? []) as unknown as Record<string, unknown>[]));
      if (!data || data.length < 1000) break;
    }
    return rows;
  };

  const exportRows = await fetchOwnedRows(
    "export_metadata",
    "epub_storage_path, cover_image_url, project_id",
    "exported_by_user_id",
    "export_metadata_lookup_failed",
  );
  const sharedRows = await fetchOwnedRows(
    "shared_outputs",
    "cover_image_path",
    "owner_user_id",
    "shared_outputs_lookup_failed",
  );
  const exportJobRows = await fetchOwnedRows(
    "export_jobs",
    "id, epub_temp_path",
    "user_id",
    "export_jobs_lookup_failed",
  );

  // Cover uploads historically used exports/<project-id>/... before export
  // metadata existed. Enumerate every owned project prefix so failed or
  // abandoned exports cannot leave user-owned objects behind.
  const projectRows = await fetchOwnedRows(
    "project_snapshots",
    "id, local_project_id",
    "user_id",
    "project_snapshots_lookup_failed",
  );
  const outlineRows = await fetchOwnedRows(
    "outlines",
    "id",
    "user_id",
    "outlines_lookup_failed",
  );

  // Storage paths are mutable metadata. Never pass a path to a service-role
  // delete unless it is derived from an ownership row we just read. Export
  // and cover objects are scoped by the owned snapshot's local project ID;
  // temporary exports are scoped by their owned export-job ID; shared images
  // are scoped by the authenticated user's immutable ID.
  const projectIDs = new Set<string>();
  const projectPrefixes: string[] = [];
  for (const row of projectRows) {
    if (typeof row.id === "string" && row.id) projectIDs.add(row.id);
    if (typeof row.local_project_id === "string" && row.local_project_id) {
      projectPrefixes.push(`exports/${row.local_project_id}`);
    }
  }

  const orphanedExports: string[] = [];
  const orphanedCovers: string[] = [];
  for (const row of projectRows ?? []) {
    if (typeof row.local_project_id !== "string" || !row.local_project_id) {
      continue;
    }
    const prefix = `exports/${row.local_project_id}`;
    for (
      const [bucket, destination] of [["exports", orphanedExports], [
        "covers",
        orphanedCovers,
      ]] as const
    ) {
      for (let offset = 0;; offset += 1000) {
        const { data, error } = await adminClient.storage.from(bucket).list(
          prefix,
          { limit: 1000, offset },
        );
        if (error) throw new Error(`storage_list_failed:${bucket}`);
        for (const object of data ?? []) {
          if (typeof object.name === "string" && object.name) {
            destination.push(`${prefix}/${object.name}`);
          }
        }
        if (!data || data.length < 1000) break;
      }
    }
  }

  return {
    exports: [
      ...(exportRows ?? []).filter((row) =>
        typeof row.project_id === "string" && projectIDs.has(row.project_id)
      ).map((row) => row.epub_storage_path).filter((path) =>
        isOwnedStoragePath(path, projectPrefixes)
      ),
      ...orphanedExports,
    ],
    covers: [
      ...(exportRows ?? []).filter((row) =>
        typeof row.project_id === "string" && projectIDs.has(row.project_id)
      ).map((row) => row.cover_image_url).filter((path) =>
        isOwnedStoragePath(path, projectPrefixes)
      ),
      ...orphanedCovers,
    ],
    sharedImages: (sharedRows ?? []).map((row) => row.cover_image_path).filter(
      (path) => isOwnedStoragePath(path, [userId]),
    ),
    tempExports: (exportJobRows ?? []).filter((row) =>
      typeof row.id === "string" && row.id
    ).map((row) => {
      const expectedPath = `export-tmp/${row.id}.epub`;
      return row.epub_temp_path === expectedPath ? expectedPath : null;
    }).filter((path): path is string => path !== null),
    outlineIds: (outlineRows ?? []).map((row) => row.id).filter(
      (id): id is string => typeof id === "string" && id.length > 0,
    ),
  };
}

export type AppleRevocationStatus =
  | "revoked"
  | "manual_required"
  | "unavailable"
  | "not_applicable";

export async function revokeAppleCredential(
  adminClient: SupabaseClient,
  userId: string,
): Promise<AppleRevocationStatus> {
  const { data, error } = await adminClient.from("apple_account_tokens").select(
    "refresh_token",
  ).eq("user_id", userId).maybeSingle();
  if (error) throw new Error("apple_token_lookup_failed");
  if (!data?.refresh_token) {
    const { data: authData, error: authLookupError } = await adminClient.auth
      .admin.getUserById(userId);
    if (authLookupError) throw new Error("apple_identity_lookup_failed");
    const hasAppleIdentity = (authData.user?.identities ?? []).some((
      identity: { provider?: string },
    ) => identity.provider === "apple");
    return hasAppleIdentity ? "manual_required" : "not_applicable";
  }
  // A stored refresh token must never be treated as revocable when any
  // credential needed to authenticate the revocation request is absent.
  // Validate the complete configuration before contacting Apple.
  const clientId = Deno.env.get("APPLE_CLIENT_ID");
  const teamId = Deno.env.get("APPLE_TEAM_ID");
  const keyId = Deno.env.get("APPLE_KEY_ID");
  const privateKey = Deno.env.get("APPLE_PRIVATE_KEY");
  if (!clientId || !teamId || !keyId || !privateKey) {
    return "manual_required";
  }
  let clientSecret: string;
  try {
    clientSecret = await createAppleClientSecret();
  } catch {
    return "manual_required";
  }
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    token: data.refresh_token,
    token_type_hint: "refresh_token",
  });
  let response: Response;
  try {
    response = await fetch("https://appleid.apple.com/auth/revoke", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
  } catch {
    return "unavailable";
  }
  if (response.ok) return "revoked";
  if (response.status >= 500 || response.status === 429) {
    return "unavailable";
  }
  let providerError: unknown;
  try {
    providerError = await response.json();
  } catch {
    providerError = null;
  }
  // invalid_grant does not prove that this client's credential was revoked.
  // Per TN3194, deletion must still complete when no usable credential remains;
  // send the user to Apple's manual revoke flow instead of claiming success.
  if (
    typeof providerError === "object" && providerError !== null &&
    (providerError as { error?: unknown }).error === "invalid_grant"
  ) return "manual_required";
  return "unavailable";
}

export interface AccountDeletionResult {
  appleRevocation: AppleRevocationStatus;
}

export async function deleteOwnedAccount(
  adminClient: SupabaseClient,
  userId: string,
): Promise<AccountDeletionResult> {
  // This fence is deliberately not an auth.users foreign key. It prevents an
  // already-started background export from recreating storage after auth user
  // deletion, and remains safe for a retry after a partial cleanup.
  await markAccountDeletion(adminClient, userId);
  const appleRevocation = await revokeAppleCredential(adminClient, userId);
  const artifacts = await collectOwnedArtifacts(adminClient, userId);
  await removeObjects(adminClient, "exports", artifacts.exports);
  await removeObjects(adminClient, "covers", artifacts.covers);
  await removeObjects(
    adminClient,
    "shared-output-images",
    artifacts.sharedImages,
  );
  await removeObjects(adminClient, "export-tmp", artifacts.tempExports);

  // These two tables have historical foreign keys without ON DELETE CASCADE;
  // remove them explicitly before deleting the auth user. All other user-owned
  // rows are deleted by their auth.users FK cascades or intentionally retained
  // with a nullable user reference.
  const { error: jobsError } = await adminClient
    .from("export_jobs")
    .delete()
    .eq("user_id", userId);
  if (jobsError) throw new Error("export_jobs_delete_failed");

  const { error: metadataError } = await adminClient
    .from("export_metadata")
    .delete()
    .eq("exported_by_user_id", userId);
  if (metadataError) throw new Error("export_metadata_delete_failed");

  // Historical foreign keys without ON DELETE CASCADE. These operations are
  // idempotent, so a retry after a partial deletion is safe.
  // chapter_runs belongs to an outline, not directly to a user. Resolve the
  // user's outline IDs first instead of querying the non-existent user_id
  // column. Chunk the IN filters so large accounts remain deletable.
  for (let offset = 0; offset < artifacts.outlineIds.length; offset += 1000) {
    const { error } = await adminClient
      .from("chapter_runs")
      .delete()
      .in("outline_id", artifacts.outlineIds.slice(offset, offset + 1000));
    if (error) throw new Error("chapter_runs_delete_failed");
  }
  for (
    const [table, column, errorCode] of [
      [
        "generation_request_logs",
        "user_id",
        "generation_request_logs_delete_failed",
      ],
      [
        "shared_output_reports",
        "reporter_user_id",
        "shared_output_reports_delete_failed",
      ],
    ] as const
  ) {
    const { error } = await adminClient.from(table).delete().eq(column, userId);
    if (error) throw new Error(errorCode);
  }

  // Preserve accounting rows while removing the deleted user as an optional
  // grant operator, so a historical grant cannot block auth.users deletion.
  const { error: grantOperatorError } = await adminClient
    .from("credit_grants")
    .update({ granted_by: null })
    .eq("granted_by", userId);
  if (grantOperatorError) {
    throw new Error("credit_grants_operator_cleanup_failed");
  }

  const { error: authError } = await adminClient.auth.admin.deleteUser(userId);
  if (authError) throw new Error("auth_user_delete_failed");
  return { appleRevocation };
}

export async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !SUPABASE_SERVICE_ROLE_KEY) {
    return json({ error: "server_configuration_error" }, 500);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return json({ error: "unauthorized" }, 401);
  }

  const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authorization } },
  });
  const { data, error } = await userClient.auth.getUser();
  if (error || !data.user) return json({ error: "unauthorized" }, 401);

  const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
  try {
    const result = await deleteOwnedAccount(adminClient, data.user.id);
    return json({
      deleted: true,
      user_id: data.user.id,
      apple_revocation: result.appleRevocation,
      manual_revocation_url:
        result.appleRevocation === "revoked" ||
            result.appleRevocation === "not_applicable"
          ? null
          : "https://support.apple.com/en-us/102571",
    });
  } catch (error) {
    const code = error instanceof Error
      ? error.message
      : "account_deletion_failed";
    // Keep logs to fixed error codes; never include request bodies, tokens, or
    // provider response payloads.
    console.error("[delete-account] deletion failed", code);
    return json({ error: "account_deletion_failed" }, 500);
  }
}

if (import.meta.main) serve(handler);
