import { AI_CONSENT_MESSAGE, requireAIConsent } from "../_shared/ai-consent.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
// jszip is a CommonJS-compatible ESM bundle in Deno runtime.
import * as JSZip from "https://esm.sh/jszip@3.10.1";
import {
  checkPublicSharingEligibility,
  checkPublicSharingImageEligibility,
  PUBLIC_SHARING_RESTRICTION_REASON,
  requireCurrentGenerationOutputEligibility,
  requireCurrentSectionEligibility,
  canonicalPublicSharingProse,
  sha256Hex,
} from "../_shared/public-sharing-eligibility.ts";
import { notifySharedOutputReport } from "../_shared/_report_alert.ts";
import { readChapterParagraphs, reviewProjectEpubEligibility } from "./project-epub-eligibility.ts";

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
};

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ALLOWED_ACTIONS = new Set([
  "generate",
  "regenerate",
  "continue",
  "remix",
]);
const ALLOWED_LENGTH_MODES = new Set(["short", "medium", "long", "chapter"]);
const ALLOWED_REPORT_REASONS = new Set([
  "inappropriate_content",
  "copyright_concern",
  "harassment_or_hate",
  "spam",
  "other",
]);
const SHARED_OUTPUT_LIST_SELECT =
  "id, owner_user_id, share_title, share_excerpt, allow_remix, source_payload_json, generation_length_mode, published_at, created_at, cover_image_path, cover_image_url, cover_image_width, cover_image_height, cover_image_content_type, content_type, export_metadata_id, book_author_name";

interface PublishRequestBody {
  sharedOutputID?: string;
  cloudGenerationOutputID?: string;
  shareTitle?: string;
  shareExcerpt?: string;
  allowRemix?: boolean;
  outputText?: string;
  sourcePayloadJSON?: unknown;
  sourcePromptPackName?: string;
  modelName?: string;
  generationAction?: string;
  generationLengthMode?: string;
  coverImagePath?: string;
  coverImageURL?: string;
  coverImageWidth?: number;
  coverImageHeight?: number;
  coverImageContentType?: string;
}

interface RemixRequestBody {
  sharedOutputID?: string;
  createdProjectLocalID?: string;
  sourcePayloadJSON?: unknown;
  createdAt?: string;
}

function jsonResponse(
  payload: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...CORS_HEADERS,
      ...headers,
    },
  });
}

function routePathFromURL(urlString: string): string {
  const pathname = new URL(urlString).pathname;
  const marker = "/public-sharing";
  const markerIndex = pathname.indexOf(marker);
  if (markerIndex < 0) {
    return pathname.replace(/\/+$/, "") || "/";
  }
  const suffix = pathname.slice(markerIndex + marker.length);
  return (suffix.replace(/\/+$/, "") || "/");
}

function isUUID(value: string | undefined | null): value is string {
  return Boolean(value && UUID_REGEX.test(value));
}

export function isReadablePublicSharedOutput(
  row: Record<string, unknown>,
): boolean {
  return row.content_type !== "epub" ||
    isUUID(typeof row.export_metadata_id === "string" ? row.export_metadata_id : null);
}

function parsePayloadJSON(input: unknown, fallback: unknown = {}): unknown {
  if (typeof input === "string") {
    try {
      return JSON.parse(input);
    } catch {
      return fallback;
    }
  }
  if (input && typeof input === "object") {
    return input;
  }
  return fallback;
}

type PublicAgeRating = "all_ages" | "13_plus" | "16_plus" | "18_plus";

export function normalizePublicAgeRating(rawValue: unknown): { ageRating: PublicAgeRating; minimumAge: number } {
  const value = typeof rawValue === "string"
    ? rawValue.trim().toLowerCase().replace(/[- ]/g, "_")
    : "";
  if (["13_plus", "pg13", "pg_13", "teen", "young_adult", "ya"].includes(value)) {
    return { ageRating: "13_plus", minimumAge: 13 };
  }
  if (["16_plus", "16", "mature_teen"].includes(value)) {
    return { ageRating: "16_plus", minimumAge: 16 };
  }
  if (["18_plus", "18", "r", "nc17", "nc_17", "adult", "mature"].includes(value)) {
    return { ageRating: "18_plus", minimumAge: 18 };
  }
  // Blank and unknown values stay baseline-safe; never infer adult content.
  return { ageRating: "all_ages", minimumAge: 0 };
}

function deriveAudienceFields(sourcePayloadJSON: unknown): {
  readingLevel: string | null;
  contentRating: string | null;
  audienceNotes: string | null;
  ageRating: PublicAgeRating;
  minimumAge: number;
} {
  const payload = sourcePayloadJSON as Record<string, unknown> | null;
  const project = payload?.project as Record<string, unknown> | undefined;
  const readingLevel = typeof project?.readingLevel === "string"
    ? project.readingLevel
    : null;
  const contentRating = typeof project?.contentRating === "string"
    ? project.contentRating
    : null;
  const audienceNotes = typeof project?.audienceNotes === "string"
    ? project.audienceNotes
    : null;
  const age = normalizePublicAgeRating(contentRating);
  return { readingLevel, contentRating, audienceNotes, ...age };
}

async function getAuthenticatedUserId(
  req: Request,
  supabaseURL: string,
  supabaseAnonKey: string,
): Promise<string | null> {
  const authHeader = req.headers.get("Authorization")?.trim();
  if (!authHeader) return null;
  const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!bearerMatch) return null;
  const bearerToken = bearerMatch[1]?.trim();
  if (!bearerToken || bearerToken === supabaseAnonKey) return null;

  try {
    const userClient = createClient(supabaseURL, supabaseAnonKey, {
      global: { headers: { Authorization: "Bearer " + bearerToken } },
    });
    const {
      data: { user },
      error,
    } = await userClient.auth.getUser();
    if (error || !user) return null;
    return user.id;
  } catch {
    return null;
  }
}

function buildShareURL(
  baseURL: string | null,
  sharedOutputID: string,
): string | null {
  if (!baseURL) return null;
  const trimmed = baseURL.trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  return `${trimmed}/shared/${sharedOutputID}`;
}

function asISOString(value: unknown): string {
  return typeof value === "string" && value ? value : new Date().toISOString();
}

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

async function extractCanonicalCover(
  epubBytes: ArrayBuffer,
): Promise<Uint8Array | null> {
  try {
    const zip = await JSZip.loadAsync(epubBytes);
    const file = zip.file("OEBPS/cover-image.jpg");
    return file ? await file.async("uint8array") : null;
  } catch (error) {
    console.error("[public-sharing] cover extraction failed:", error);
    return null;
  }
}

async function moderateCoverBytes(bytes: Uint8Array, contentType: string): Promise<"eligible" | "restricted" | "unavailable"> {
  const key = Deno.env.get("OPENAI_API_KEY");
  if (!key) return "unavailable";
  try {
    const dataURL = `data:${contentType};base64,${btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))}`;
    const result = await checkPublicSharingImageEligibility(dataURL, key);
    return result.eligible ? "eligible" : "restricted";
  } catch (error) {
    console.error("[public-sharing] cover moderation failed:", error);
    return "unavailable";
  }
}

function safeProjectPayload(snapshotJSON: unknown): Record<string, unknown> {
  const snapshot = snapshotJSON as Record<string, unknown> | null;
  const project = snapshot?.project as Record<string, unknown> | undefined;
  const stringValue = (key: string): string | null =>
    typeof project?.[key] === "string" && String(project[key]).trim()
      ? String(project[key]).trim()
      : null;
  return {
    project: {
      summary: stringValue("summary"),
      readingLevel: stringValue("readingLevel"),
      contentRating: stringValue("contentRating"),
      audienceNotes: stringValue("audienceNotes"),
    },
  };
}

export function epubPublicationOwnerMatches(
  sharedOwnerUserID: unknown,
  exportOwnerUserID: unknown,
): boolean {
  return typeof sharedOwnerUserID === "string" &&
    typeof exportOwnerUserID === "string" &&
    sharedOwnerUserID.length > 0 &&
    sharedOwnerUserID === exportOwnerUserID;
}

function publicBookExcerpt(
  bookDescription: unknown,
  snapshotJSON: unknown,
): string {
  if (typeof bookDescription === "string" && bookDescription.trim()) {
    return bookDescription.trim();
  }
  const payload = safeProjectPayload(snapshotJSON);
  const summary = (payload.project as Record<string, unknown>).summary;
  return typeof summary === "string" ? summary : "";
}

type SharingClient = any;

interface HandlerOverrides {
  adminClient?: SharingClient;
  authenticatedUserId?: string | null;
  supabaseURL?: string;
  publicShareBaseURL?: string | null;
  sharingEnabled?: boolean;
  epubModerationFetch?: typeof fetch;
  epubModerationKey?: string;
  consentCheck?: (userID: string) => Promise<void>;
}

export async function handler(
  req: Request,
  overrides: HandlerOverrides = {},
): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const sharingEnabled = Object.prototype.hasOwnProperty.call(
      overrides,
      "sharingEnabled",
    )
    ? overrides.sharingEnabled === true
    : !["0", "false", "no"].includes(
      (Deno.env.get("PUBLIC_SHARING_ENABLED") ?? "true").trim().toLowerCase(),
    );
  if (!sharingEnabled) {
    return jsonResponse(
      { status: "failed", errorCode: "public_sharing_disabled", error: "Public sharing is disabled for this release" },
      404,
    );
  }

  if (!["GET", "POST", "DELETE"].includes(req.method)) {
    return jsonResponse({ status: "failed", error: "Method not allowed" }, 405);
  }

  const supabaseURL = overrides.supabaseURL ?? Deno.env.get("SUPABASE_URL");
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (
    !supabaseURL ||
    (!overrides.adminClient && (!supabaseAnonKey || !serviceRoleKey))
  ) {
    return jsonResponse(
      {
        status: "failed",
        errorCode: "backend_config_missing",
        error: "Server configuration error",
      },
      500,
    );
  }

  const adminClient = overrides.adminClient ?? createClient(
    supabaseURL,
    serviceRoleKey!,
  );
  const authenticatedUserId = Object.prototype.hasOwnProperty.call(
      overrides,
      "authenticatedUserId",
    )
    ? overrides.authenticatedUserId ?? null
    : await getAuthenticatedUserId(req, supabaseURL, supabaseAnonKey!);
  const routePath = routePathFromURL(req.url);
  const segments = routePath.split("/").filter(Boolean);
  const publicShareBaseURL = Object.prototype.hasOwnProperty.call(
      overrides,
      "publicShareBaseURL",
    )
    ? overrides.publicShareBaseURL ?? null
    : Deno.env.get("PUBLIC_SHARE_WEB_BASE_URL") ?? null;

  const requireUser = (): string | Response =>
    authenticatedUserId ?? jsonResponse(
      { status: "failed", errorCode: "unauthenticated", error: "Unauthorized" },
      401,
    );

  // Existing publication/moderation policy remains unchanged. Consent is
  // required only before routes that may disclose content to external AI.
  if (req.method === "POST" && authenticatedUserId &&
      ["/cover-images", "/shared-outputs", "/shared-outputs/epub"].includes(routePath)) {
    const checkConsent = overrides.consentCheck ??
      ((userID: string) => requireAIConsent(adminClient, userID));
    try { await checkConsent(authenticatedUserId); } catch {
      return jsonResponse({ status: "failed", errorCode: "ai_consent_required", error: AI_CONSENT_MESSAGE }, 403);
    }
  }

  if (req.method === "GET" && routePath === "/section-eligibility") {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    const ids = new URL(req.url).searchParams.getAll("section_id").filter(isUUID);
    if (ids.length === 0) return jsonResponse({ items: [] });
    const { data, error } = await adminClient.from("section_embeddings")
      .select("outline_section_id, raw_text, public_sharing_eligible, public_sharing_checked_content_hash, public_sharing_checked_at, outline_sections!inner(outlines!inner(user_id))")
      .eq("outline_sections.outlines.user_id", userIDOrError)
      .in("outline_section_id", ids);
    if (error) return jsonResponse({ status: "failed", error: "Could not load eligibility" }, 500);
    const items = [];
    for (const row of (data ?? []) as Array<Record<string, unknown>>) {
      const rawText = typeof row.raw_text === "string" ? row.raw_text : "";
      const currentHash = await sha256Hex(canonicalPublicSharingProse(rawText));
      items.push({ sectionID: String(row.outline_section_id), eligible: row.public_sharing_checked_content_hash === currentHash ? row.public_sharing_eligible : null, checkedAt: row.public_sharing_checked_at ?? null });
    }
    return jsonResponse({ items });
  }

  if (req.method === "GET" && routePath === "/shared-outputs") {
    const { data, error } = await adminClient
      .from("shared_outputs")
      .select(SHARED_OUTPUT_LIST_SELECT)
      .in("visibility", ["shared", "unlisted"])
      .is("unpublished_at", null)
      .order("published_at", { ascending: false })
      .limit(100);

    if (error) {
      console.error("[public-sharing] list shared outputs error:", error);
      return jsonResponse({
        status: "failed",
        error: "Could not load shared outputs",
      }, 500);
    }

    let rows = (data ?? []) as Array<Record<string, unknown>>;
    rows = rows.filter(isReadablePublicSharedOutput);
    if (authenticatedUserId && rows.length > 0) {
      const { data: blocks } = await adminClient.from("user_blocks")
        .select("blocked_user_id")
        .eq("blocker_user_id", authenticatedUserId);
      const blocked = new Set((blocks ?? []).map((row: Record<string, unknown>) =>
        String(row.blocked_user_id ?? "")));
      rows = rows.filter((row) => !blocked.has(String(row.owner_user_id ?? "")));
    }
    const ownerIds = [
      ...new Set(
        rows.map((row) => row.owner_user_id).filter((id): id is string =>
          typeof id === "string"
        ),
      ),
    ];
    let displayNameByUserId = new Map<string, string>();

    if (ownerIds.length > 0) {
      const { data: profileRows } = await adminClient
        .from("profiles")
        .select("id, display_name")
        .in("id", ownerIds);
      displayNameByUserId = new Map(
        ((profileRows ?? []) as Array<Record<string, unknown>>)
          .filter((row) =>
            typeof row.id === "string" && typeof row.display_name === "string"
          )
          .map((row) => [row.id as string, row.display_name as string]),
      );
    }

    const items = rows.map((row) => {
      const sourcePayload = row.source_payload_json as unknown;
      const audience = deriveAudienceFields(sourcePayload);
      const ownerUserID = typeof row.owner_user_id === "string"
        ? row.owner_user_id
        : "";
      return {
        sharedOutputID: String(row.id ?? ""),
        isOwner: authenticatedUserId === ownerUserID,
        shareTitle: typeof row.share_title === "string" ? row.share_title : "",
        shareExcerpt: typeof row.share_excerpt === "string"
          ? row.share_excerpt
          : "",
        contentType: row.content_type === "epub" ? "epub" : "text",
        bookAuthorName: typeof row.book_author_name === "string"
          ? row.book_author_name
          : null,
        authorDisplayName: displayNameByUserId.get(ownerUserID) ?? null,
        createdAt: typeof row.published_at === "string"
          ? row.published_at
          : asISOString(row.created_at),
        allowRemix: Boolean(row.allow_remix),
        generationLengthMode: typeof row.generation_length_mode === "string"
          ? row.generation_length_mode
          : null,
        contentRating: audience.contentRating,
        ageRating: audience.ageRating,
        minimumAge: audience.minimumAge,
        readingLevel: audience.readingLevel,
        coverImagePath: typeof row.cover_image_path === "string"
          ? row.cover_image_path
          : null,
        coverImageURL: typeof row.cover_image_url === "string"
          ? row.cover_image_url
          : null,
        coverImageWidth: typeof row.cover_image_width === "number"
          ? row.cover_image_width
          : null,
        coverImageHeight: typeof row.cover_image_height === "number"
          ? row.cover_image_height
          : null,
        coverImageContentType: typeof row.cover_image_content_type === "string"
          ? row.cover_image_content_type
          : null,
      };
    });

    return jsonResponse({ items }, 200);
  }

  if (
    req.method === "GET" && segments[0] === "shared-outputs" &&
    segments.length === 2
  ) {
    const sharedOutputID = segments[1];
    if (!isUUID(sharedOutputID)) {
      return jsonResponse({
        status: "failed",
        error: "Invalid shared output ID",
      }, 400);
    }

    const { data, error } = await adminClient
      .from("shared_outputs")
      .select("*")
      .eq("id", sharedOutputID)
      .maybeSingle();

    if (error) {
      console.error("[public-sharing] detail error:", error);
      return jsonResponse({
        status: "failed",
        error: "Could not load shared output",
      }, 500);
    }
    if (!data) {
      return jsonResponse({
        status: "failed",
        error: "Shared output not found",
      }, 404);
    }

    const ownerUserID = String(
      (data as Record<string, unknown>).owner_user_id ?? "",
    );
    if (authenticatedUserId && authenticatedUserId !== ownerUserID) {
      const { data: block } = await adminClient.from("user_blocks")
        .select("blocked_user_id")
        .eq("blocker_user_id", authenticatedUserId)
        .eq("blocked_user_id", ownerUserID)
        .maybeSingle();
      if (block) {
        return jsonResponse({ status: "failed", error: "Shared output not found" }, 404);
      }
    }
    const visibility = String(
      (data as Record<string, unknown>).visibility ?? "private",
    );
    const unpublishedAt = (data as Record<string, unknown>).unpublished_at;
    const isPublicVisible =
      (visibility === "shared" || visibility === "unlisted") && !unpublishedAt;
    const isOwner = authenticatedUserId === ownerUserID;
    if (!isPublicVisible && !isOwner) {
      return jsonResponse({
        status: "failed",
        error: "Shared output not found",
      }, 404);
    }

    const { data: profileData } = ownerUserID
      ? await adminClient.from("profiles").select("display_name").eq(
        "id",
        ownerUserID,
      ).maybeSingle()
      : { data: null };

    const sourcePayload = (data as Record<string, unknown>).source_payload_json;
    const audience = deriveAudienceFields(sourcePayload);
    const sharedOutputRecord = data as Record<string, unknown>;
    const allowRemix = Boolean(sharedOutputRecord.allow_remix);

    return jsonResponse(
      {
        sharedOutputID: String(sharedOutputRecord.id ?? ""),
        shareTitle: typeof sharedOutputRecord.share_title === "string"
          ? sharedOutputRecord.share_title
          : "",
        shareExcerpt: typeof sharedOutputRecord.share_excerpt === "string"
          ? sharedOutputRecord.share_excerpt
          : "",
        contentType: sharedOutputRecord.content_type === "epub"
          ? "epub"
          : "text",
        bookAuthorName: typeof sharedOutputRecord.book_author_name === "string"
          ? sharedOutputRecord.book_author_name
          : null,
        outputText: sharedOutputRecord.content_type === "epub"
          ? ""
          : (typeof sharedOutputRecord.output_text === "string"
            ? sharedOutputRecord.output_text
            : ""),
        authorDisplayName:
          typeof (profileData as Record<string, unknown> | null)
              ?.display_name === "string"
            ? (profileData as unknown as Record<string, unknown>).display_name
            : null,
        ownerUserID,
        sourcePromptPackName:
          typeof sharedOutputRecord.source_prompt_pack_name === "string"
            ? sharedOutputRecord.source_prompt_pack_name
            : null,
        modelName: typeof sharedOutputRecord.model_name === "string"
          ? sharedOutputRecord.model_name
          : null,
        generationAction:
          typeof sharedOutputRecord.generation_action === "string"
            ? sharedOutputRecord.generation_action
            : null,
        generationLengthMode:
          typeof sharedOutputRecord.generation_length_mode === "string"
            ? sharedOutputRecord.generation_length_mode
            : null,
        allowRemix,
        createdAt: asISOString(
          sharedOutputRecord.published_at ?? sharedOutputRecord.created_at,
        ),
        shareURL: buildShareURL(publicShareBaseURL, sharedOutputID),
        readingLevel: audience.readingLevel,
        contentRating: audience.contentRating,
        ageRating: audience.ageRating,
        minimumAge: audience.minimumAge,
        audienceNotes: audience.audienceNotes,
        sourcePayloadJSON: allowRemix
          ? JSON.stringify(sourcePayload ?? {})
          : null,
        coverImagePath: typeof sharedOutputRecord.cover_image_path === "string"
          ? sharedOutputRecord.cover_image_path
          : null,
        coverImageURL: typeof sharedOutputRecord.cover_image_url === "string"
          ? sharedOutputRecord.cover_image_url
          : null,
        coverImageWidth:
          typeof sharedOutputRecord.cover_image_width === "number"
            ? sharedOutputRecord.cover_image_width
            : null,
        coverImageHeight:
          typeof sharedOutputRecord.cover_image_height === "number"
            ? sharedOutputRecord.cover_image_height
            : null,
        coverImageContentType:
          typeof sharedOutputRecord.cover_image_content_type === "string"
            ? sharedOutputRecord.cover_image_content_type
            : null,
      },
      200,
    );
  }

  if (req.method === "POST" && routePath === "/cover-images") {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    let body: { sharedOutputID?: unknown; imageBase64?: unknown; width?: unknown; height?: unknown; contentType?: unknown };
    try { body = await req.json(); } catch { return jsonResponse({ status: "failed", error: "Invalid JSON body" }, 400); }
    const sharedOutputID = typeof body.sharedOutputID === "string" ? body.sharedOutputID.trim() : "";
    const imageBase64 = typeof body.imageBase64 === "string" ? body.imageBase64.trim() : "";
    const contentType = typeof body.contentType === "string" ? body.contentType.trim().toLowerCase() : "";
    const width = body.width; const height = body.height;
    if (!isUUID(sharedOutputID) || !imageBase64 || !contentType.startsWith("image/") ||
        typeof width !== "number" || !Number.isInteger(width) || width <= 0 ||
        typeof height !== "number" || !Number.isInteger(height) || height <= 0) {
      return jsonResponse({ status: "failed", error: "Invalid cover image payload" }, 422);
    }
    const key = Deno.env.get("OPENAI_API_KEY");
    if (!key) return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Cover moderation is not available." }, 503);
    const dataURL = `data:${contentType};base64,${imageBase64}`;
    let eligibility;
    try { eligibility = await checkPublicSharingImageEligibility(dataURL, key); }
    catch (error) { console.error("[public-sharing] cover moderation failed:", error); return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Cover moderation is not available." }, 503); }
    if (!eligibility.eligible) return jsonResponse({ status: "failed", errorCode: PUBLIC_SHARING_RESTRICTION_REASON, error: "This cover cannot be published publicly." }, 422);
    let bytes: Uint8Array;
    try { bytes = Uint8Array.from(atob(imageBase64), (character) => character.charCodeAt(0)); }
    catch { return jsonResponse({ status: "failed", error: "Invalid cover image encoding" }, 422); }
    const coverPath = `${userIDOrError}/${sharedOutputID}/${crypto.randomUUID()}.${contentType.split("/")[1] || "bin"}`;
    const { error: uploadError } = await adminClient.storage.from("shared-output-images").upload(coverPath, bytes, { contentType, upsert: false });
    if (uploadError) return jsonResponse({ status: "failed", error: "Could not store cover image" }, 500);
    return jsonResponse({ sharedOutputID, coverImagePath: coverPath, coverImageURL: `${supabaseURL!.replace(/\/+$/, "")}/storage/v1/object/public/shared-output-images/${coverPath}`, coverImageWidth: width, coverImageHeight: height, coverImageContentType: contentType });
  }

  if (req.method === "POST" && routePath === "/shared-outputs/epub") {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    const userID = userIDOrError;
    let body: { exportMetadataID?: unknown };
    try {
      body = await req.json() as { exportMetadataID?: unknown };
    } catch {
      return jsonResponse(
        { status: "failed", error: "Invalid JSON body" },
        400,
      );
    }
    const exportMetadataID = typeof body.exportMetadataID === "string"
      ? body.exportMetadataID.trim()
      : "";
    if (!isUUID(exportMetadataID)) {
      return jsonResponse({
        status: "failed",
        error: "Invalid exportMetadataID",
      }, 422);
    }

    const { data: exportRow, error: exportError } = await adminClient
      .from("export_metadata")
      .select(
        "id, project_id, book_title, author_name, book_description, epub_storage_path, epub_sha256, is_active, exported_by_user_id, source_kind, source_generation_output_id",
      )
      .eq("id", exportMetadataID).maybeSingle();
    if (exportError) {
      return jsonResponse(
        { status: "failed", error: "Could not load export" },
        500,
      );
    }
    if (!exportRow) {
      return jsonResponse({ status: "failed", error: "Export not found" }, 404);
    }
    if (String(exportRow.exported_by_user_id) !== userID) {
      return jsonResponse({
        status: "failed",
        error: "You do not own this export",
      }, 403);
    }
    if (!exportRow.is_active) {
      return jsonResponse(
        { status: "failed", error: "Export is inactive" },
        410,
      );
    }
    if (
      typeof exportRow.epub_storage_path !== "string" ||
      !exportRow.epub_storage_path.trim()
    ) {
      return jsonResponse({
        status: "failed",
        error: "Export has no EPUB artifact",
      }, 422);
    }
    const { data: epubBytes, error: epubReadError } = await adminClient.storage
      .from("exports").download(exportRow.epub_storage_path);
    if (epubReadError || !epubBytes) {
      console.error(
        "[public-sharing] canonical EPUB read failed:",
        epubReadError,
      );
      return jsonResponse({
        status: "failed",
        error: "Could not read EPUB artifact",
      }, 500);
    }
    const epubBuffer = await epubBytes.arrayBuffer();
    const sourceKind = String(exportRow.source_kind ?? "project");
    const sourceGenerationOutputID = normalizeOptionalString(
      exportRow.source_generation_output_id,
    );
    let epubEligibility;
    if (sourceKind === "generation_output" && sourceGenerationOutputID) {
      const { data: sourceOutput, error: sourceOutputError } = await adminClient
        .from("generation_outputs")
        .select("id, user_id, output_text")
        .eq("id", sourceGenerationOutputID)
        .maybeSingle();
      if (sourceOutputError) throw new Error(sourceOutputError.message);
      if (!sourceOutput || String(sourceOutput.user_id ?? "") !== userID) {
        return jsonResponse({ status: "failed", error: "Generation output not found" }, 404);
      }
      const sourceText = String(sourceOutput.output_text ?? "").trim();
      if (!sourceText) {
        return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Public-sharing eligibility is not yet available." }, 503);
      }
      epubEligibility = await requireCurrentGenerationOutputEligibility(
        adminClient,
        sourceGenerationOutputID,
        sourceText,
      );
      if (!epubEligibility.ok && epubEligibility.reason === "public_sharing_eligibility_missing") {
        const key = Deno.env.get("OPENAI_API_KEY");
        if (!key) return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Public-sharing eligibility is not yet available." }, 503);
        try {
          const direct = await checkPublicSharingEligibility(sourceText, key);
          if (direct.eligible) epubEligibility = { ok: true };
          else epubEligibility = { ok: false, reason: PUBLIC_SHARING_RESTRICTION_REASON, sectionIDs: epubEligibility.sectionIDs };
        } catch (error) {
          console.error("[public-sharing] standalone EPUB eligibility failed:", error);
          return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Public-sharing eligibility is not yet available." }, 503);
        }
      }
    } else {
      try {
        const zip = await JSZip.loadAsync(epubBuffer);
        const chapterPaths = Object.keys(zip.files).filter((path) =>
          /^OEBPS\/text\/section-\d+\.xhtml$/.test(path)
        );
        const chapters = await Promise.all(chapterPaths.map(async (path) =>
          readChapterParagraphs(path, await zip.file(path)!.async("string"))
        ));
        epubEligibility = await reviewProjectEpubEligibility(
          adminClient,
          String(exportRow.project_id),
          chapters,
          overrides.epubModerationKey ?? Deno.env.get("OPENAI_API_KEY"),
          overrides.epubModerationFetch ?? fetch,
        );
      } catch (error) {
        console.error("[public-sharing] EPUB eligibility recovery failed:", error);
        return jsonResponse({
          status: "failed", errorCode: "public_sharing_eligibility_missing",
          error: "Public-sharing eligibility is temporarily unavailable.",
        }, 503);
      }
    }
    if (!epubEligibility.ok) {
      return jsonResponse({
        status: "failed",
        errorCode: epubEligibility.reason,
        error: epubEligibility.reason === PUBLIC_SHARING_RESTRICTION_REASON
          ? "This EPUB cannot be published publicly because a section contains sexual content involving a minor."
          : "Public-sharing eligibility is temporarily unavailable for one or more sections.",
        sectionIDs: epubEligibility.sectionIDs,
      }, epubEligibility.reason === PUBLIC_SHARING_RESTRICTION_REASON ? 422 : 503);
    }
    const { data: snapshot } = await adminClient.from("project_snapshots")
      .select("snapshot_json").eq("id", exportRow.project_id).maybeSingle();
    const sourcePayload = safeProjectPayload(snapshot?.snapshot_json);
    const excerpt = publicBookExcerpt(
      exportRow.book_description,
      snapshot?.snapshot_json,
    );

    const { data: existing, error: existingError } = await adminClient
      .from("shared_outputs").select("id").eq(
        "export_metadata_id",
        exportMetadataID,
      ).maybeSingle();
    if (existingError) {
      return jsonResponse({
        status: "failed",
        error: "Could not load publication",
      }, 500);
    }
    const write = {
      owner_user_id: userID,
      generation_output_id: null,
      content_type: "epub",
      export_metadata_id: exportMetadataID,
      book_author_name: exportRow.author_name,
      share_title: exportRow.book_title,
      share_excerpt: excerpt,
      output_text: "",
      source_payload_json: sourcePayload,
      source_prompt_pack_name: "",
      model_name: "",
      generation_action: "generate",
      generation_length_mode: "long",
      allow_remix: false,
      visibility: "shared",
      unpublished_at: null,
      published_at: new Date().toISOString(),
    };
    const query = existing
      ? adminClient.from("shared_outputs").update(write).eq("id", existing.id)
        .eq("owner_user_id", userID)
      : adminClient.from("shared_outputs").insert(write);
    let { data: saved, error: saveError } = await query.select(
      "id, visibility, published_at",
    ).single();
    let reusedConcurrentPublication = false;
    if (!existing && saveError?.code === "23505") {
      // The unique export_metadata_id index may have been won by another
      // publish request after both requests found no existing row. Read only
      // the successful publication for this exact owned EPUB; do not suppress
      // unrelated database failures or resurrect an unpublished row.
      const { data: winner, error: winnerError } = await adminClient
        .from("shared_outputs")
        .select("id, visibility, published_at")
        .eq("export_metadata_id", exportMetadataID)
        .eq("owner_user_id", userID)
        .eq("content_type", "epub")
        .eq("visibility", "shared")
        .is("unpublished_at", null)
        .maybeSingle();
      if (!winnerError && winner?.id && winner.published_at) {
        saved = winner;
        saveError = null;
        reusedConcurrentPublication = true;
      }
    }
    if (saveError || !saved) {
      console.error("[public-sharing] EPUB publish error:", saveError);
      return jsonResponse(
        { status: "failed", error: "Could not publish EPUB" },
        500,
      );
    }

    // The winning request owns cover publication; a concurrent duplicate
    // returns its same publication rather than repeating the cover work.
    // The EPUB remains private. Only its canonical JPEG cover is copied publicly.
    if (!reusedConcurrentPublication) {
      const cover = await extractCanonicalCover(epubBuffer);
      if (cover) {
        const coverModeration = await moderateCoverBytes(cover, "image/jpeg");
        if (coverModeration !== "eligible") {
          console.warn("[public-sharing] EPUB cover withheld:", coverModeration);
        } else {
        const coverPath = `${userID}/${saved.id}/epub-cover.jpg`;
        const { error: uploadError } = await adminClient.storage.from(
          "shared-output-images",
        )
          .upload(coverPath, cover, {
            contentType: "image/jpeg",
            upsert: true,
          });
        if (!uploadError) {
          const coverURL = `${
            supabaseURL.replace(/\/+$/, "")
          }/storage/v1/object/public/shared-output-images/${coverPath}`;
          await adminClient.from("shared_outputs").update({
            cover_image_path: coverPath,
            cover_image_url: coverURL,
            cover_image_content_type: "image/jpeg",
            cover_image_width: null,
            cover_image_height: null,
          }).eq("id", saved.id);
        } else {console.error(
            "[public-sharing] cover upload failed:",
            uploadError,
          );}
        }
      }
    }
    return jsonResponse({
      sharedOutputID: String(saved.id),
      shareURL: buildShareURL(publicShareBaseURL, String(saved.id)),
      visibility: String(saved.visibility ?? "shared"),
      publishedAt: saved.published_at ?? new Date().toISOString(),
    });
  }

  if (
    req.method === "GET" && segments[0] === "shared-outputs" &&
    segments.length === 3 && segments[2] === "epub"
  ) {
    const sharedOutputID = segments[1];
    if (!isUUID(sharedOutputID)) {
      return jsonResponse({ status: "failed", error: "Not found" }, 404);
    }
    const { data: shared, error: sharedError } = await adminClient.from(
      "shared_outputs",
    )
      .select(
        "id, owner_user_id, content_type, visibility, unpublished_at, export_metadata_id, source_payload_json",
      )
      .eq("id", sharedOutputID).maybeSingle();
    if (
      sharedError || !shared || shared.content_type !== "epub" ||
      !["shared", "unlisted"].includes(String(shared.visibility)) ||
      shared.unpublished_at ||
      !isUUID(shared.export_metadata_id)
    ) {
      return jsonResponse(
        { status: "failed", error: "Shared EPUB not found" },
        404,
      );
    }
    const { data: exportRow } = await adminClient.from("export_metadata")
      .select(
        "id, book_title, author_name, epub_sha256, epub_storage_path, is_active, exported_by_user_id",
      )
      .eq("id", shared.export_metadata_id).maybeSingle();
    if (
      !exportRow || !exportRow.is_active ||
      !epubPublicationOwnerMatches(
        shared.owner_user_id,
        exportRow.exported_by_user_id,
      ) ||
      typeof exportRow.epub_storage_path !== "string" ||
      !exportRow.epub_storage_path
    ) {
      return jsonResponse(
        { status: "failed", error: "Shared EPUB not found" },
        404,
      );
    }
    const { data: signed, error: signError } = await adminClient.storage.from(
      "exports",
    )
      .createSignedUrl(exportRow.epub_storage_path, 300);
    if (signError || !signed?.signedUrl) {
      console.error("[public-sharing] shared EPUB signing failed:", signError);
      return jsonResponse(
        { status: "failed", error: "Could not sign EPUB" },
        500,
      );
    }
    const audience = deriveAudienceFields(shared.source_payload_json);
    return jsonResponse({
      signedURL: signed.signedUrl,
      expiresAt: new Date(Date.now() + 300000).toISOString(),
      sharedOutputID,
      bookTitle: exportRow.book_title,
      authorName: exportRow.author_name,
      epubSHA256: exportRow.epub_sha256 ?? "",
      ageRating: audience.ageRating,
      minimumAge: audience.minimumAge,
    });
  }

  if (req.method === "POST" && routePath === "/shared-outputs") {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    const userID = userIDOrError;

    let body: PublishRequestBody;
    try {
      body = await req.json() as PublishRequestBody;
    } catch {
      return jsonResponse(
        { status: "failed", error: "Invalid JSON body" },
        400,
      );
    }

    const requestedSharedOutputID = normalizeOptionalString(
      body.sharedOutputID,
    );
    if (body.sharedOutputID !== undefined && !requestedSharedOutputID) {
      return jsonResponse({
        status: "failed",
        error: "sharedOutputID must be a non-empty UUID",
      }, 422);
    }
    if (requestedSharedOutputID && !isUUID(requestedSharedOutputID)) {
      return jsonResponse({
        status: "failed",
        error: "sharedOutputID must be a UUID",
      }, 422);
    }

    const cloudGenerationOutputID = normalizeOptionalString(
      body.cloudGenerationOutputID,
    );
    if (!cloudGenerationOutputID || !isUUID(cloudGenerationOutputID)) {
      return jsonResponse({
        status: "failed",
        error: "cloudGenerationOutputID must be a UUID",
      }, 422);
    }
    const generationOutputID = cloudGenerationOutputID;

    const { data: generationOutput, error: generationLookupError } =
      await adminClient
        .from("generation_outputs")
        .select("id, user_id, outline_section_id, output_text")
        .eq("id", generationOutputID)
        .maybeSingle();
    if (generationLookupError) {
      console.error(
        "[public-sharing] generation ownership lookup error:",
        generationLookupError,
      );
      return jsonResponse({
        status: "failed",
        error: "Could not validate generation output ownership",
      }, 500);
    }
    if (!generationOutput) {
      return jsonResponse({
        status: "failed",
        error: "Generation output not found",
      }, 404);
    }
    if (
      String((generationOutput as Record<string, unknown>).user_id ?? "") !==
        userID
    ) {
      return jsonResponse({
        status: "failed",
        error: "You do not own this generation output",
      }, 403);
    }

    const outputText = String(
      (generationOutput as Record<string, unknown>).output_text ?? "",
    ).trim();
    if (!outputText) {
      return jsonResponse({
        status: "failed",
        error: "Generation output has no text to publish",
      }, 422);
    }

    const sectionID = String((generationOutput as Record<string, unknown>).outline_section_id ?? "");
    if (isUUID(sectionID)) {
      let textEligibility = await requireCurrentSectionEligibility(
        adminClient,
        sectionID,
        outputText,
      );
      if (!textEligibility.ok && textEligibility.reason === "public_sharing_eligibility_missing") {
        const key = Deno.env.get("OPENAI_API_KEY");
        if (!key) return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Public-sharing eligibility is not yet available." }, 503);
        try {
          const direct = await checkPublicSharingEligibility(outputText, key);
          if (direct.eligible) textEligibility = { ok: true };
          else textEligibility = { ok: false, reason: PUBLIC_SHARING_RESTRICTION_REASON, sectionIDs: [sectionID] };
        } catch (error) {
          console.error("[public-sharing] exact output eligibility failed:", error);
          return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Public-sharing eligibility is not yet available." }, 503);
        }
      }
      if (!textEligibility.ok) {
        return jsonResponse({
          status: "failed",
          errorCode: textEligibility.reason,
          error: textEligibility.reason === PUBLIC_SHARING_RESTRICTION_REASON
            ? "This output cannot be published publicly because a section contains sexual content involving a minor."
            : "Public-sharing eligibility is not yet available for every section.",
          sectionIDs: textEligibility.sectionIDs,
        }, 422);
      }
    } else {
      const openaiKey = Deno.env.get("OPENAI_API_KEY");
      if (!openaiKey) {
        return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Public-sharing eligibility is not yet available." }, 503);
      }
      try {
        const directEligibility = await checkPublicSharingEligibility(outputText, openaiKey);
        if (!directEligibility.eligible) {
          return jsonResponse({
            status: "failed",
            errorCode: PUBLIC_SHARING_RESTRICTION_REASON,
            error: "This output cannot be published publicly because it contains sexual content involving a minor.",
          }, 422);
        }
      } catch (error) {
        console.error("[public-sharing] direct-output eligibility failed:", error);
        return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Public-sharing eligibility is not yet available." }, 503);
      }
    }

    const {
      data: existingSharedOutput,
      error: existingSharedOutputLookupError,
    } = requestedSharedOutputID
      ? await adminClient
        .from("shared_outputs")
        .select("id, owner_user_id")
        .eq("id", requestedSharedOutputID)
        .maybeSingle()
      : { data: null, error: null };
    if (existingSharedOutputLookupError) {
      console.error(
        "[public-sharing] shared output lookup error:",
        existingSharedOutputLookupError,
      );
      return jsonResponse({
        status: "failed",
        error: "Could not validate shared output ownership",
      }, 500);
    }
    if (
      existingSharedOutput &&
      String(
          (existingSharedOutput as Record<string, unknown>).owner_user_id ?? "",
        ) !== userID
    ) {
      return jsonResponse({
        status: "failed",
        error: "You do not own this shared output",
      }, 403);
    }

    const coverImagePath = normalizeOptionalString(body.coverImagePath);
    const coverImageURL = normalizeOptionalString(body.coverImageURL);
    const rawCoverImageWidth = body.coverImageWidth;
    const rawCoverImageHeight = body.coverImageHeight;
    const coverImageWidth = typeof rawCoverImageWidth === "number" &&
        Number.isInteger(rawCoverImageWidth) &&
        rawCoverImageWidth > 0
      ? rawCoverImageWidth
      : null;
    const coverImageHeight = typeof rawCoverImageHeight === "number" &&
        Number.isInteger(rawCoverImageHeight) &&
        rawCoverImageHeight > 0
      ? rawCoverImageHeight
      : null;
    const coverImageContentType = normalizeOptionalString(
      body.coverImageContentType,
    );
    const hasAnyCoverField = body.coverImagePath !== undefined ||
      body.coverImageURL !== undefined ||
      body.coverImageWidth !== undefined ||
      body.coverImageHeight !== undefined ||
      body.coverImageContentType !== undefined;
    if (rawCoverImageWidth !== undefined && coverImageWidth === null) {
      return jsonResponse({
        status: "failed",
        error: "coverImageWidth must be a positive integer",
      }, 422);
    }
    if (rawCoverImageHeight !== undefined && coverImageHeight === null) {
      return jsonResponse({
        status: "failed",
        error: "coverImageHeight must be a positive integer",
      }, 422);
    }
    if (
      hasAnyCoverField &&
      (!coverImagePath || !coverImageURL || !coverImageWidth ||
        !coverImageHeight || !coverImageContentType)
    ) {
      return jsonResponse(
        {
          status: "failed",
          error:
            "cover image metadata must include path, URL, width, height, and content type",
        },
        422,
      );
    }
    if (coverImageContentType && !coverImageContentType.startsWith("image/")) {
      return jsonResponse({
        status: "failed",
        error: "coverImageContentType must be an image MIME type",
      }, 422);
    }
    if (hasAnyCoverField) {
      if (!requestedSharedOutputID) {
        return jsonResponse({
          status: "failed",
          error:
            "sharedOutputID is required when cover image metadata is provided",
        }, 422);
      }
      const expectedCoverPrefix = `${userID}/${requestedSharedOutputID}/`;
      if (!coverImagePath?.startsWith(expectedCoverPrefix)) {
        return jsonResponse(
          {
            status: "failed",
            error:
              "coverImagePath must match user and shared output ownership path",
          },
          422,
        );
      }
      if (coverImagePath.includes("..")) {
        return jsonResponse({
          status: "failed",
          error: "coverImagePath contains invalid path traversal segments",
        }, 422);
      }
      const normalizedSupabaseURL = supabaseURL.trim().replace(/\/+$/, "");
      const expectedCoverImageURL =
        `${normalizedSupabaseURL}/storage/v1/object/public/shared-output-images/${coverImagePath}`;
      if (coverImageURL !== expectedCoverImageURL) {
        return jsonResponse({
          status: "failed",
          error: "coverImageURL does not match expected public storage URL",
        }, 422);
      }
    }

    if (hasAnyCoverField) {
      const { data: coverBytes, error: coverReadError } = await adminClient.storage
        .from("shared-output-images").download(coverImagePath!);
      if (coverReadError || !coverBytes) {
        return jsonResponse({ status: "failed", error: "Could not verify cover image" }, 422);
      }
      const coverModeration = await moderateCoverBytes(
        new Uint8Array(await coverBytes.arrayBuffer()),
        coverImageContentType!,
      );
      if (coverModeration === "restricted") {
        return jsonResponse({ status: "failed", errorCode: PUBLIC_SHARING_RESTRICTION_REASON, error: "This cover cannot be published publicly." }, 422);
      }
      if (coverModeration !== "eligible") {
        return jsonResponse({ status: "failed", errorCode: "public_sharing_eligibility_missing", error: "Cover moderation is not yet available." }, 503);
      }
    }

    const sourcePayloadJSON = parsePayloadJSON(body.sourcePayloadJSON, {});

    const generationAction = ALLOWED_ACTIONS.has(String(body.generationAction))
      ? String(body.generationAction)
      : "generate";
    const generationLengthMode =
      ALLOWED_LENGTH_MODES.has(String(body.generationLengthMode))
        ? String(body.generationLengthMode)
        : "medium";

    const sharedOutputWritePayload = {
      owner_user_id: userID,
      generation_output_id: generationOutputID,
      share_title: typeof body.shareTitle === "string"
        ? body.shareTitle.trim()
        : "",
      share_excerpt: typeof body.shareExcerpt === "string"
        ? body.shareExcerpt.trim()
        : "",
      allow_remix: Boolean(body.allowRemix),
      output_text: outputText,
      source_payload_json: sourcePayloadJSON,
      source_prompt_pack_name: typeof body.sourcePromptPackName === "string"
        ? body.sourcePromptPackName
        : "",
      model_name: typeof body.modelName === "string" ? body.modelName : "",
      generation_action: generationAction,
      generation_length_mode: generationLengthMode,
      visibility: "shared",
      unpublished_at: null,
      published_at: new Date().toISOString(),
      cover_image_path: coverImagePath,
      cover_image_url: coverImageURL,
      cover_image_width: coverImageWidth,
      cover_image_height: coverImageHeight,
      cover_image_content_type: coverImageContentType,
    };

    const { data, error } = existingSharedOutput
      ? await adminClient
        .from("shared_outputs")
        .update(sharedOutputWritePayload)
        .eq("id", requestedSharedOutputID as string)
        .eq("owner_user_id", userID)
        .select("id, visibility, published_at")
        .single()
      : await adminClient
        .from("shared_outputs")
        .insert({
          ...(requestedSharedOutputID ? { id: requestedSharedOutputID } : {}),
          ...sharedOutputWritePayload,
        })
        .select("id, visibility, published_at")
        .single();

    if (error || !data) {
      console.error("[public-sharing] publish error:", error);
      return jsonResponse({
        status: "failed",
        error: "Could not publish shared output",
      }, 500);
    }

    const sharedOutputID = String((data as Record<string, unknown>).id);
    return jsonResponse(
      {
        sharedOutputID,
        shareURL: buildShareURL(publicShareBaseURL, sharedOutputID),
        visibility: String(
          (data as Record<string, unknown>).visibility ?? "shared",
        ),
        publishedAt: (data as Record<string, unknown>).published_at ??
          new Date().toISOString(),
      },
      200,
    );
  }

  if (
    req.method === "DELETE" && segments[0] === "shared-outputs" &&
    segments.length === 2
  ) {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    const userID = userIDOrError;
    const sharedOutputID = segments[1];
    if (!isUUID(sharedOutputID)) {
      return jsonResponse({
        status: "failed",
        error: "Invalid shared output ID",
      }, 400);
    }

    const { data, error } = await adminClient
      .from("shared_outputs")
      .update({
        visibility: "private",
        unpublished_at: new Date().toISOString(),
      })
      .eq("id", sharedOutputID)
      .eq("owner_user_id", userID)
      .is("unpublished_at", null)
      .select("id")
      .maybeSingle();

    if (error) {
      console.error("[public-sharing] unpublish error:", error);
      return jsonResponse({
        status: "failed",
        error: "Could not unpublish shared output",
      }, 500);
    }
    if (!data) {
      return jsonResponse({
        status: "failed",
        error: "Shared output not found",
      }, 404);
    }

    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (
    req.method === "POST" && segments[0] === "shared-outputs" &&
    segments.length === 3 &&
    segments[2] === "reports"
  ) {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    const userID = userIDOrError;
    const sharedOutputID = segments[1];
    if (!isUUID(sharedOutputID)) {
      return jsonResponse({
        status: "failed",
        error: "Invalid shared output ID",
      }, 400);
    }

    let body: Record<string, unknown>;
    try {
      body = await req.json() as Record<string, unknown>;
    } catch {
      return jsonResponse(
        { status: "failed", error: "Invalid JSON body" },
        400,
      );
    }

    const reason = typeof body.reason === "string" ? body.reason : "";
    if (!ALLOWED_REPORT_REASONS.has(reason)) {
      return jsonResponse(
        { status: "failed", error: "Invalid report reason" },
        422,
      );
    }

    const { data: target, error: lookupError } = await adminClient
      .from("shared_outputs")
      .select("id, owner_user_id, share_title")
      .eq("id", sharedOutputID)
      .in("visibility", ["shared", "unlisted"])
      .is("unpublished_at", null)
      .maybeSingle();
    if (lookupError) {
      return jsonResponse({
        status: "failed",
        error: "Could not validate shared output",
      }, 500);
    }
    if (!target) {
      return jsonResponse({
        status: "failed",
        error: "Shared output not found",
      }, 404);
    }

    const ownerUserID = typeof target.owner_user_id === "string"
      ? target.owner_user_id
      : "";
    let creatorDisplayName: string | null = null;
    if (ownerUserID) {
      const { data: profile } = await adminClient
        .from("profiles")
        .select("display_name")
        .eq("id", ownerUserID)
        .maybeSingle();
      creatorDisplayName = typeof profile?.display_name === "string"
        ? profile.display_name
        : null;
    }
    const details = typeof body.details === "string" ? body.details : "";

    const { data: report, error } = await adminClient.from("shared_output_reports").insert({
      shared_output_id: sharedOutputID,
      reporter_user_id: userID,
      reason,
      details,
    }).select("id, created_at").single();

    if (error) {
      console.error("[public-sharing] report insert error:", error);
      return jsonResponse({
        status: "failed",
        error: "Could not submit report",
      }, 500);
    }
    const reportID = String((report as Record<string, unknown> | null)?.id ?? "");
    const createdAt = String((report as Record<string, unknown> | null)?.created_at ?? new Date().toISOString());
    const alert = notifySharedOutputReport({
      reportID,
      sharedOutputID,
      sharedOutputURL: buildShareURL(publicShareBaseURL, sharedOutputID),
      shareTitle: typeof target.share_title === "string" ? target.share_title : null,
      creatorDisplayName,
      reason,
      details,
      createdAt,
    });
    const runtime = (globalThis as { EdgeRuntime?: { waitUntil?: (promise: Promise<unknown>) => void } }).EdgeRuntime;
    if (runtime?.waitUntil) runtime.waitUntil(alert);
    else void alert;
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  if (routePath === "/blocks" || (segments[0] === "blocks" && segments.length === 2)) {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    const userID = userIDOrError;
    if (req.method === "GET") {
      const { data, error } = await adminClient.from("user_blocks")
        .select("blocked_user_id, created_at")
        .eq("blocker_user_id", userID);
      if (error) return jsonResponse({ status: "failed", error: "Could not load blocked creators" }, 500);
      const blockRows = (data ?? []) as Array<Record<string, unknown>>;
      const blockedUserIDs = blockRows
        .map((row) => typeof row.blocked_user_id === "string" ? row.blocked_user_id : null)
        .filter((id): id is string => id !== null);
      const { data: profiles } = blockedUserIDs.length > 0
        ? await adminClient.from("profiles").select("id, display_name").in("id", blockedUserIDs)
        : { data: [] };
      const displayNameByUserID = new Map(
        ((profiles ?? []) as Array<Record<string, unknown>>)
          .filter((profile) => typeof profile.id === "string")
          .map((profile) => [
            profile.id as string,
            typeof profile.display_name === "string" ? profile.display_name : null,
          ] as const),
      );
      return jsonResponse({
        blocks: blockRows.map((row) => ({
          blocked_user_id: row.blocked_user_id,
          created_at: row.created_at,
          display_name: displayNameByUserID.get(String(row.blocked_user_id)) ?? null,
        })),
      });
    }
    if (req.method === "POST" && routePath === "/blocks") {
      let body: { blockedUserID?: unknown };
      try { body = await req.json() as { blockedUserID?: unknown }; }
      catch { return jsonResponse({ status: "failed", error: "Invalid JSON body" }, 400); }
      const blockedUserID = typeof body.blockedUserID === "string" ? body.blockedUserID.trim() : "";
      if (!isUUID(blockedUserID)) return jsonResponse({ status: "failed", error: "blockedUserID must be a UUID" }, 422);
      if (blockedUserID === userID) return jsonResponse({ status: "failed", error: "You cannot block yourself" }, 422);
      const { error } = await adminClient.from("user_blocks").upsert({
        blocker_user_id: userID, blocked_user_id: blockedUserID,
      }, { onConflict: "blocker_user_id,blocked_user_id", ignoreDuplicates: true });
      if (error) return jsonResponse({ status: "failed", error: "Could not block creator" }, 500);
      return jsonResponse({ status: "ok", blockedUserID });
    }
    if (req.method === "DELETE") {
      const blockedUserID = segments[1];
      if (!isUUID(blockedUserID)) return jsonResponse({ status: "failed", error: "Invalid blocked user ID" }, 422);
      const { error } = await adminClient.from("user_blocks").delete()
        .eq("blocker_user_id", userID).eq("blocked_user_id", blockedUserID);
      if (error) return jsonResponse({ status: "failed", error: "Could not unblock creator" }, 500);
      return jsonResponse({ status: "ok", blockedUserID });
    }
    return jsonResponse({ status: "failed", error: "Method not allowed" }, 405);
  }

  if (req.method === "POST" && routePath === "/remix-events") {
    const userIDOrError = requireUser();
    if (userIDOrError instanceof Response) return userIDOrError;
    const userID = userIDOrError;

    let body: RemixRequestBody;
    try {
      body = await req.json() as RemixRequestBody;
    } catch {
      return jsonResponse(
        { status: "failed", error: "Invalid JSON body" },
        400,
      );
    }

    if (!isUUID(body.sharedOutputID)) {
      return jsonResponse(
        { status: "failed", error: "Invalid sharedOutputID" },
        422,
      );
    }

    const { data: sharedOutput, error: sharedOutputError } = await adminClient
      .from("shared_outputs")
      .select("owner_user_id, visibility, unpublished_at, allow_remix")
      .eq("id", body.sharedOutputID)
      .maybeSingle();
    if (sharedOutputError || !sharedOutput) {
      return jsonResponse({ status: "failed", error: "Shared output not found" }, 404);
    }

    const sharedOutputRecord = sharedOutput as Record<string, unknown>;
    const ownerUserID = String(sharedOutputRecord.owner_user_id ?? "");
    const isPublicVisible =
      (sharedOutputRecord.visibility === "shared" ||
        sharedOutputRecord.visibility === "unlisted") &&
      !sharedOutputRecord.unpublished_at;
    if (!isPublicVisible || sharedOutputRecord.allow_remix !== true) {
      return jsonResponse({ status: "failed", error: "Shared output not found" }, 404);
    }

    const { data: block } = await adminClient.from("user_blocks")
      .select("blocked_user_id")
      .eq("blocker_user_id", userID)
      .eq("blocked_user_id", ownerUserID)
      .maybeSingle();
    if (block) {
      return jsonResponse({ status: "failed", error: "Shared output not found" }, 404);
    }

    const createdProjectLocalID = typeof body.createdProjectLocalID === "string"
      ? body.createdProjectLocalID
      : "";

    const createdAt = body.createdAt ? new Date(body.createdAt) : new Date();
    if (Number.isNaN(createdAt.getTime())) {
      return jsonResponse({
        status: "failed",
        error: "Invalid createdAt timestamp",
      }, 422);
    }

    const { error } = await adminClient.from("remix_events").insert({
      user_id: userID,
      shared_output_id: body.sharedOutputID,
      created_project_local_id: createdProjectLocalID || null,
      source_payload_json: parsePayloadJSON(body.sourcePayloadJSON, null),
      created_at: createdAt.toISOString(),
    });

    if (error) {
      console.error("[public-sharing] remix event insert error:", error);
      return jsonResponse({
        status: "failed",
        error: "Could not record remix event",
      }, 500);
    }
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  return jsonResponse({ status: "failed", error: "Not found" }, 404);
}

if (import.meta.main) {
  Deno.serve((req: Request) => handler(req));
}
