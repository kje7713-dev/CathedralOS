import JSZip from "https://esm.sh/jszip@3.10.1";
import {
  assert,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  epubPublicationOwnerMatches,
  handler,
  isReadablePublicSharedOutput,
  normalizePublicAgeRating,
} from "./index.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-2222-2222-222222222222";
const EXPORT_ID = "33333333-3333-4333-8333-333333333333";
const SHARED_ID = "44444444-4444-4444-8444-444444444444";

function request(method: string, path: string, body?: unknown): Request {
  return new Request(`https://example.test/public-sharing${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function enabledHandler(
  requestValue: Request,
  overrides: Record<string, unknown> = {},
) {
  return await handler(requestValue, { sharingEnabled: true, ...overrides });
}

function mockClient(options: {
  owner?: string;
  exportOwner?: string;
  active?: boolean;
  contentType?: string;
  visibility?: string;
  unpublishedAt?: string | null;
  existing?: boolean;
  signed?: boolean;
  eligible?: boolean | null;
  checkedHash?: string | null;
  exportedProse?: string;
  extraCachedSection?: boolean;
  concurrentPublish?: boolean;
  publicationInsertError?: string;
  conflictWinnerOwner?: string;
  conflictWinnerVisibility?: string;
  blocked?: boolean;
} = {}) {
  const state = {
    owner: options.owner ?? OWNER,
    exportOwner: options.exportOwner ?? OWNER,
    active: options.active ?? true,
    contentType: options.contentType ?? "epub",
    visibility: options.visibility ?? "shared",
    unpublishedAt: options.unpublishedAt ?? null,
    existing: options.existing ?? false,
    signed: options.signed ?? true,
    eligible: options.eligible === undefined ? true : options.eligible,
    checkedHash: options.checkedHash === undefined
      ? "bc01b0b1c3725bc34ac150fe980818c1d8c2ad9047a4aa55425f0a9a686dfd66"
      : options.checkedHash,
    eligibilityWrites: [] as Record<string, unknown>[],
    blocked: options.blocked ?? false,
    createdSignedURLCalls: 0,
    publicationInsertAttempts: 0,
    publicationRecoveryReads: 0,
    writes: [] as Record<string, unknown>[],
  };
  const exportRow = () => ({
    id: EXPORT_ID,
    project_id: "55555555-5555-4555-8555-555555555555",
    book_title: "Canonical Server Title",
    author_name: "Canonical Server Author",
    book_description: "Canonical description",
    epub_storage_path: "exports/book.epub",
    epub_sha256: "sha256",
    is_active: state.active,
    exported_by_user_id: state.exportOwner,
  });
  const sharedRow = () => ({
    id: SHARED_ID,
    owner_user_id: state.owner,
    content_type: state.contentType,
    visibility: state.visibility,
    unpublished_at: state.unpublishedAt,
    export_metadata_id: EXPORT_ID,
    allow_remix: true,
  });
  let initialPublicationReads = 0;
  let releaseInitialReads: () => void = () => {};
  const initialReadsBarrier = new Promise<void>((resolve) => {
    releaseInitialReads = resolve;
  });
  const query = (
    table: string,
    operation = "select",
    value?: Record<string, unknown>,
  ) => {
    const chain: Record<string, unknown> = {};
    chain.select = () => chain;
    const filters = new Map<string, unknown>();
    chain.eq = (key: string, value: unknown) => { filters.set(key, value); return chain; };
    chain.in = () => chain;
    chain.is = (key: string, value: unknown) => { filters.set(key, value); return chain; };
    chain.order = () => chain;
    chain.limit = () => chain;
    chain.then = (resolve: (value: unknown) => unknown) => {
      if (table === "section_embeddings") {
        return resolve({
          data: [{
            id: "88888888-8888-4888-8888-888888888888",
            generation_output_id: "77777777-7777-4777-8777-777777777777",
            outline_section_id: "66666666-6666-4666-8666-666666666666",
            raw_text: "eligible section",
            public_sharing_eligible: state.eligible,
            public_sharing_checked_content_hash: state.checkedHash,
          }, ...(options.extraCachedSection ? [{
            id: "99999999-9999-4999-8999-999999999999",
            generation_output_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            outline_section_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
            raw_text: "already reviewed section",
            public_sharing_eligible: true,
            public_sharing_checked_content_hash: "53886547935919caff5c6b125ff190ea4bad99b0edbd319aaa9599596d9ba296",
          }] : [])],
          error: null,
        });
      }
      if (table === "profiles") {
        return resolve({
          data: [{ id: state.owner, display_name: "StoryDonkey Review Publisher" }],
          error: null,
        });
      }
      if (table === "user_blocks") {
        return resolve({
          data: state.blocked
            ? [{ blocked_user_id: state.owner, created_at: "2026-11-10T00:00:00Z" }]
            : [],
          error: null,
        });
      }
      return resolve({ data: [], error: null });
    };
    chain.insert = (row: Record<string, unknown>) => {
      if (table === "shared_outputs" && (options.concurrentPublish || options.publicationInsertError)) {
        state.publicationInsertAttempts++;
      } else {
        state.writes.push(row);
        state.existing = true;
      }
      return query(table, "insert", row);
    };
    chain.update = (row: Record<string, unknown>) => {
      if (table === "section_embeddings") {
        state.eligibilityWrites.push(row);
        state.eligible = row.public_sharing_eligible as boolean;
        state.checkedHash = String(row.public_sharing_checked_content_hash);
      } else state.writes.push(row);
      return query(table, "update", row);
    };
    chain.maybeSingle = async () => {
      if (table === "section_embeddings") {
        return {
          data: {
            id: "88888888-8888-4888-8888-888888888888",
            generation_output_id: "77777777-7777-4777-8777-777777777777",
            outline_section_id: "66666666-6666-4666-8666-666666666666",
            raw_text: "eligible section",
            public_sharing_eligible: state.eligible,
            public_sharing_checked_content_hash: state.checkedHash,
          },
          error: null,
        };
      }
      if (table === "export_metadata") {
        return { data: exportRow(), error: null };
      }
      if (table === "generation_outputs") {
        return {
          data: {
            id: "77777777-7777-4777-8777-777777777777",
            user_id: state.owner,
            outline_section_id: "66666666-6666-4666-8666-666666666666",
            output_text: "eligible section",
          },
          error: null,
        };
      }
      if (table === "project_snapshots") {
        return {
          data: {
            snapshot_json: {
              project: { summary: "Fallback summary" },
              outlines: [{
                sections: [{ id: "66666666-6666-4666-8666-666666666666" },
                ...(options.extraCachedSection ? [{ id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }] : [])],
              }],
            },
          },
          error: null,
        };
      }
      if (table === "shared_outputs") {
        if (options.concurrentPublish && filters.has("export_metadata_id") &&
            !filters.has("owner_user_id") && initialPublicationReads < 2) {
          initialPublicationReads++;
          if (initialPublicationReads === 2) releaseInitialReads();
          await initialReadsBarrier;
          // Both transactions saw no publication before the first insert.
          return { data: null, error: null };
        }
        if (filters.has("export_metadata_id") && filters.has("owner_user_id")) {
          state.publicationRecoveryReads++;
          const winner = {
            ...sharedRow(),
            owner_user_id: options.conflictWinnerOwner ?? state.owner,
            visibility: options.conflictWinnerVisibility ?? state.visibility,
            published_at: "2026-09-23T00:00:00Z",
          };
          const matches = state.existing && [...filters].every(([key, val]) =>
            (winner as Record<string, unknown>)[key] === val
          );
          return { data: matches ? winner : null, error: null };
        }
        return { data: state.existing ? sharedRow() : null, error: null };
      }
      if (table === "user_blocks") {
        return { data: state.blocked ? { blocked_user_id: state.owner } : null, error: null };
      }
      return { data: null, error: null };
    };
    chain.single = async () => {
      if (table === "shared_outputs") {
        if (operation === "insert" && options.publicationInsertError) {
          // Simulate a unique conflict without an owned, published winning row,
          // or an unrelated database write error.
          if (options.conflictWinnerOwner || options.conflictWinnerVisibility) state.existing = true;
          return { data: null, error: { code: options.publicationInsertError, message: "insert failed" } };
        }
        if (operation === "insert" && options.concurrentPublish) {
          if (state.existing) return {
            data: null, error: { code: "23505", message: "duplicate export_metadata_id" },
          };
          state.existing = true;
          if (value) state.writes.push(value);
        }
        return {
          data: {
            id: SHARED_ID,
            visibility: "shared",
            published_at: "2026-09-23T00:00:00Z",
          },
          error: null,
        };
      }
      return { data: null, error: null };
    };
    return chain;
  };
  const storage = {
    from: (bucket: string) => ({
      download: async () => {
        const zip = new JSZip();
        zip.file("OEBPS/text/section-1.xhtml",
          `<html><body><h1>Chapter</h1><p>${options.exportedProse ?? "eligible section"}</p></body></html>`);
        if (options.extraCachedSection) {
          zip.file("OEBPS/text/section-2.xhtml",
            "<html><body><h1>Chapter</h1><p>already reviewed section</p></body></html>");
        }
        const bytes = await zip.generateAsync({ type: "arraybuffer" });
        return { data: new Blob([bytes]), error: null };
      },
      upload: async () => ({ error: null }),
      createSignedUrl: async () => {
        state.createdSignedURLCalls += 1;
        return state.signed
          ? {
            data: { signedUrl: "https://signed.test/book.epub" },
            error: null,
          }
          : { data: null, error: { message: "sign failed" } };
      },
    }),
  };
  return {
    state,
    from: (table: string) => query(table),
    storage,
  } as any;
}

Deno.test("EPUB download provenance accepts matching shared and export owners", () => {
  assertEquals(epubPublicationOwnerMatches(OWNER, OWNER), true);
});

Deno.test("EPUB download provenance rejects cross-owner linkage", () => {
  assertEquals(epubPublicationOwnerMatches(OWNER, OTHER), false);
  assertEquals(epubPublicationOwnerMatches(OWNER, null), false);
  assertEquals(epubPublicationOwnerMatches("", OWNER), false);
});

Deno.test("blocks list includes creator display names", async () => {
  const response = await enabledHandler(
    request("GET", "/blocks"),
    {
      adminClient: mockClient({ blocked: true }),
      consentCheck: async () => {}, authenticatedUserId: OTHER,
      supabaseURL: "https://example.test",
    },
  );

  assertEquals(response.status, 200);
  assertEquals(await response.json(), {
    blocks: [{
      blocked_user_id: OWNER,
      created_at: "2026-11-10T00:00:00Z",
      display_name: "StoryDonkey Review Publisher",
    }],
  });
});

Deno.test("EPUB publish rejects non-owner and inactive exports", async () => {
  const nonOwner = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: mockClient({ exportOwner: OTHER }),
      consentCheck: async () => {}, authenticatedUserId: OWNER,
      supabaseURL: "https://example.test",
    },
  );
  assertEquals(nonOwner.status, 403);

  const inactive = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: mockClient({ active: false }),
      consentCheck: async () => {}, authenticatedUserId: OWNER,
      supabaseURL: "https://example.test",
    },
  );
  assertEquals(inactive.status, 410);
});

Deno.test("EPUB publish uses canonical metadata and reuses the same shared row", async () => {
  const client = mockClient();
  const overrides = {
    adminClient: client,
    consentCheck: async () => {}, authenticatedUserId: OWNER,
    supabaseURL: "https://example.test",
    publicShareBaseURL: "https://share.example.test",
  };
  const first = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    overrides,
  );
  const second = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    overrides,
  );
  assertEquals(first.status, 200);
  assertEquals(second.status, 200);
  assertEquals(client.state.existing, true);
  assertEquals(client.state.writes.length >= 2, true);
  assertEquals(client.state.writes[0].share_title, "Canonical Server Title");
  assertEquals(
    client.state.writes[0].book_author_name,
    "Canonical Server Author",
  );
  assertEquals((await first.json()).sharedOutputID, SHARED_ID);
  assertEquals((await second.json()).sharedOutputID, SHARED_ID);
});


Deno.test("normal publication uses persisted generation output text, not client text", async () => {
  const client = mockClient();
  const response = await enabledHandler(
    request("POST", "/shared-outputs", {
      cloudGenerationOutputID: "77777777-7777-4777-8777-777777777777",
      outputText: "attacker-controlled text",
      shareTitle: "Test",
    }),
    {
      adminClient: client,
      consentCheck: async () => {}, authenticatedUserId: OWNER,
      supabaseURL: "https://example.test",
      publicShareBaseURL: "https://share.example.test",
    },
  );
  assertEquals(response.status, 200);
  assertEquals(client.state.writes[0]?.output_text, "eligible section");
});

Deno.test("EPUB publication rejects a current restricted section", async () => {
  const response = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: mockClient({ eligible: false }),
      consentCheck: async () => {}, authenticatedUserId: OWNER,
      supabaseURL: "https://example.test",
      publicShareBaseURL: "https://share.example.test",
    },
  );
  assertEquals(response.status, 422);
  assertEquals(
    (await response.json()).errorCode,
    "sexual_content_involving_minors",
  );
});

Deno.test("valid public EPUB returns a five-minute signed URL", async () => {
  const client = mockClient({ existing: true });
  const response = await enabledHandler(
    request("GET", `/shared-outputs/${SHARED_ID}/epub`),
    { adminClient: client, supabaseURL: "https://example.test" },
  );
  assertEquals(response.status, 200);
  assertEquals(
    (await response.json()).signedURL,
    "https://signed.test/book.epub",
  );
  assertEquals(client.state.createdSignedURLCalls, 1);
});

Deno.test("unavailable EPUB states never sign a URL", async () => {
  for (
    const options of [
      { visibility: "private" },
      { contentType: "text" },
      { active: false },
      { owner: OWNER, exportOwner: OTHER },
    ]
  ) {
    const client = mockClient({ ...options, existing: true });
    const response = await enabledHandler(
      request("GET", `/shared-outputs/${SHARED_ID}/epub`),
      { adminClient: client, supabaseURL: "https://example.test" },
    );
    assertEquals(response.status, 404);
    assertEquals(client.state.createdSignedURLCalls, 0);
  }
});

Deno.test("unpublished EPUB is unavailable", async () => {
  const client = mockClient({
    unpublishedAt: "2026-09-23T00:00:00Z",
    existing: true,
  });
  const response = await enabledHandler(
    request("GET", `/shared-outputs/${SHARED_ID}/epub`),
    { adminClient: client, supabaseURL: "https://example.test" },
  );
  assertEquals(response.status, 404);
  assert(client.state.createdSignedURLCalls === 0);
});

Deno.test("public sharing is fail-closed when the release gate is disabled", async () => {
  const response = await handler(
    request("GET", "/shared-outputs"),
    { sharingEnabled: false },
  );
  assertEquals(response.status, 404);
  assertEquals((await response.json()).errorCode, "public_sharing_disabled");
});


Deno.test("remix-events rejects a blocked creator without inserting an event", async () => {
  const client = mockClient({ existing: true, blocked: true });
  const response = await enabledHandler(
    request("POST", "/remix-events", { sharedOutputID: SHARED_ID }),
    { adminClient: client, consentCheck: async () => {}, authenticatedUserId: OTHER, supabaseURL: "https://example.test" },
  );
  assertEquals(response.status, 404);
  assertEquals(client.state.writes.filter((row: Record<string, unknown>) => row.shared_output_id === SHARED_ID), []);
});

Deno.test("remix-events inserts an event for an unblocked creator", async () => {
  const client = mockClient({ existing: true, blocked: false });
  const response = await enabledHandler(
    request("POST", "/remix-events", { sharedOutputID: SHARED_ID }),
    { adminClient: client, consentCheck: async () => {}, authenticatedUserId: OTHER, supabaseURL: "https://example.test" },
  );
  assertEquals(response.status, 204);
  assertEquals(client.state.writes.filter((row: Record<string, unknown>) => row.shared_output_id === SHARED_ID).length, 1);
});


Deno.test("normalizePublicAgeRating maps legacy ratings and keeps unknown values baseline-safe", () => {
  assertEquals(normalizePublicAgeRating("g"), { ageRating: "all_ages", minimumAge: 0 });
  assertEquals(normalizePublicAgeRating("PG"), { ageRating: "all_ages", minimumAge: 0 });
  assertEquals(normalizePublicAgeRating("pg_13"), { ageRating: "13_plus", minimumAge: 13 });
  assertEquals(normalizePublicAgeRating("r"), { ageRating: "18_plus", minimumAge: 18 });
  assertEquals(normalizePublicAgeRating("unknown"), { ageRating: "all_ages", minimumAge: 0 });
  assertEquals(normalizePublicAgeRating(""), { ageRating: "all_ages", minimumAge: 0 });
});

Deno.test("public shared output list rejects orphaned EPUB rows", () => {
  assertEquals(
    isReadablePublicSharedOutput({ content_type: "text", export_metadata_id: null }),
    true,
  );
  assertEquals(
    isReadablePublicSharedOutput({ content_type: "epub", export_metadata_id: EXPORT_ID }),
    true,
  );
  assertEquals(
    isReadablePublicSharedOutput({ content_type: "epub", export_metadata_id: null }),
    false,
  );
});

function moderationResponse(eligible: boolean): Response {
  return new Response(JSON.stringify({
    results: [{ categories: { "sexual/minors": !eligible } }],
  }));
}

Deno.test("EPUB publish retries the missing eligibility, persists it and publishes without rechecking on repeat", async () => {
  const client = mockClient({ eligible: null, checkedHash: null, extraCachedSection: true });
  const inputs: string[] = [];
  const overrides = {
    adminClient: client,
    consentCheck: async () => {}, authenticatedUserId: OWNER,
    supabaseURL: "https://example.test",
    epubModerationKey: "test-key",
    epubModerationFetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
      inputs.push(JSON.parse(String(init?.body)).input);
      return inputs.length === 1 ? new Response("timeout", { status: 504 }) : moderationResponse(true);
    },
  };
  const publish = () => enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }), overrides,
  );
  assertEquals((await publish()).status, 200);
  assertEquals(inputs, ["eligible section", "eligible section"]);
  assertEquals(client.state.eligibilityWrites.length, 1);
  assertEquals(client.state.eligibilityWrites[0].public_sharing_eligible, true);
  assertEquals(client.state.eligibilityWrites[0].public_sharing_restriction_reason, null);
  assertEquals((await publish()).status, 200);
  assertEquals(inputs.length, 2);
});

Deno.test("EPUB stale restriction is rechecked against the exported prose", async () => {
  const client = mockClient({ eligible: false, checkedHash: "stale-hash" });
  const response = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: client, consentCheck: async () => {}, authenticatedUserId: OWNER, supabaseURL: "https://example.test",
      epubModerationKey: "test-key",
      epubModerationFetch: async () => moderationResponse(true),
    },
  );
  assertEquals(response.status, 200);
  assertEquals(client.state.eligibilityWrites.length, 1);
});

Deno.test("EPUB refuses publication when the missing check returns a restriction", async () => {
  const client = mockClient({ eligible: null, checkedHash: null });
  const response = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: client, consentCheck: async () => {}, authenticatedUserId: OWNER, supabaseURL: "https://example.test",
      epubModerationKey: "test-key",
      epubModerationFetch: async () => moderationResponse(false),
    },
  );
  assertEquals(response.status, 422);
  assertEquals((await response.json()).errorCode, "sexual_content_involving_minors");
  assertEquals(client.state.eligibilityWrites[0].public_sharing_eligible, false);
  assertEquals(client.state.writes.length, 0);
});

Deno.test("EPUB public sharing remains retryable when both moderation attempts time out", async () => {
  const client = mockClient({ eligible: null, checkedHash: null });
  let calls = 0;
  const response = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: client, consentCheck: async () => {}, authenticatedUserId: OWNER, supabaseURL: "https://example.test",
      epubModerationKey: "test-key", epubModerationFetch: async () => {
        calls++;
        return new Response("timeout", { status: 504 });
      },
    },
  );
  assertEquals(response.status, 503);
  assertEquals((await response.json()).errorCode, "public_sharing_eligibility_missing");
  assertEquals(calls, 2);
  assertEquals(client.state.eligibilityWrites.length, 0);
  assertEquals(client.state.writes.length, 0);
});

Deno.test("EPUB uses archived prose rather than approving it with a current memory verdict", async () => {
  const client = mockClient({ exportedProse: "archived &amp; different" });
  const inputs: string[] = [];
  const response = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: client, consentCheck: async () => {}, authenticatedUserId: OWNER, supabaseURL: "https://example.test",
      epubModerationKey: "test-key",
      epubModerationFetch: async (_input: RequestInfo | URL, init?: RequestInit) => {
        inputs.push(JSON.parse(String(init?.body)).input);
        return moderationResponse(false);
      },
    },
  );
  assertEquals(response.status, 422);
  assertEquals(inputs, ["archived & different"]);
  assertEquals(client.state.eligibilityWrites.length, 0);
  assertEquals(client.state.writes.length, 0);
});

Deno.test("simultaneous EPUB publication requests return one successful shared publication", async () => {
  const client = mockClient({ concurrentPublish: true });
  const publish = () => enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    {
      adminClient: client,
      consentCheck: async () => {}, authenticatedUserId: OWNER,
      supabaseURL: "https://example.test",
      publicShareBaseURL: "https://share.example.test",
    },
  );
  const [a, b] = await Promise.all([publish(), publish()]);
  assertEquals([a.status, b.status], [200, 200]);
  assertEquals(await a.json(), await b.json());
  assertEquals(client.state.publicationInsertAttempts, 2);
  assertEquals(client.state.publicationRecoveryReads, 1);
  assertEquals(client.state.writes.filter((row: Record<string, unknown>) =>
    row.export_metadata_id === EXPORT_ID).length, 1);
});

Deno.test("EPUB publication does not mask unrelated insert failures", async () => {
  const client = mockClient({ publicationInsertError: "42501" });
  const response = await enabledHandler(
    request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
    { adminClient: client, consentCheck: async () => {}, authenticatedUserId: OWNER, supabaseURL: "https://example.test" },
  );
  assertEquals(response.status, 500);
  assertEquals(client.state.publicationRecoveryReads, 0);
});

Deno.test("EPUB unique conflict without an owned published winner remains an error", async () => {
  for (const options of [
    { publicationInsertError: "23505" },
    { publicationInsertError: "23505", conflictWinnerOwner: OTHER },
    { publicationInsertError: "23505", conflictWinnerVisibility: "private" },
  ]) {
    const client = mockClient(options);
    const response = await enabledHandler(
      request("POST", "/shared-outputs/epub", { exportMetadataID: EXPORT_ID }),
      { adminClient: client, consentCheck: async () => {}, authenticatedUserId: OWNER, supabaseURL: "https://example.test" },
    );
    assertEquals(response.status, 500);
    assertEquals(client.state.publicationRecoveryReads, 1);
    assertEquals((await response.json()).sharedOutputID, undefined);
  }
});
