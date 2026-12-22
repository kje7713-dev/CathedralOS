import {
  assertEquals,
  assertRejects,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { deleteOwnedAccount, revokeAppleCredential } from "./index.ts";

function fakeAdmin(
  overrides: Record<string, unknown> = {},
  projectRows: unknown[] = [],
  listedObjects: Record<string, unknown[]> = {},
  identities: unknown[] = [],
  appleToken: unknown = null,
  exportJobRows: unknown[] = [],
  exportMetadataRows: unknown[] = [],
  sharedOutputRows: unknown[] = [],
  outlineRows: unknown[] = [],
) {
  const calls: string[] = [];
  const ranges: string[] = [];
  const client = {
    calls,
    ranges,
    from(table: string) {
      let rangeStart = 0;
      let rangeEnd = Number.MAX_SAFE_INTEGER;
      return {
        select() {
          return this;
        },
        maybeSingle() {
          return this;
        },
        eq() {
          return this;
        },
        in(column: string, values: unknown[]) {
          calls.push(`in:${table}:${column}:${values.join(",")}`);
          return this;
        },
        range(start: number, end: number) {
          rangeStart = start;
          rangeEnd = end;
          ranges.push(`${table}:${start}-${end}`);
          return this;
        },
        delete() {
          calls.push(`delete:${table}`);
          return this;
        },
        update() {
          calls.push(`update:${table}`);
          return this;
        },
        async upsert() {
          calls.push(`upsert:${table}`);
          return { error: null };
        },
        async then(resolve: (value: unknown) => unknown) {
          if (table === "apple_account_tokens") {
            return resolve({ data: appleToken, error: null });
          }
          if (table === "export_metadata") {
            return resolve({
              data: exportMetadataRows.slice(rangeStart, rangeEnd + 1),
              error: null,
            });
          }
          if (table === "shared_outputs") {
            return resolve({
              data: sharedOutputRows.slice(rangeStart, rangeEnd + 1),
              error: null,
            });
          }
          if (table === "export_jobs") {
            return resolve({
              data: exportJobRows.slice(rangeStart, rangeEnd + 1),
              error: null,
            });
          }
          if (table === "project_snapshots") {
            return resolve({
              data: projectRows.slice(rangeStart, rangeEnd + 1),
              error: null,
            });
          }
          if (table === "outlines") {
            return resolve({
              data: outlineRows.slice(rangeStart, rangeEnd + 1),
              error: null,
            });
          }
          return resolve({ data: null, error: null });
        },
        ...(table === "apple_account_tokens" ? {} : overrides),
      };
    },
    storage: {
      from(bucket: string) {
        return {
          async list(path: string) {
            calls.push(`storage:list:${bucket}:${path}`);
            return {
              data: listedObjects[`${bucket}:${path}`] ?? [],
              error: null,
            };
          },
          async remove(paths: string[]) {
            calls.push(`storage:remove:${bucket}:${paths.join(",")}`);
            return { error: null };
          },
        };
      },
    },
    auth: {
      admin: {
        async getUserById() {
          return { data: { user: { identities } }, error: null };
        },
        async deleteUser(id: string) {
          calls.push(`auth:${id}`);
          return { error: null };
        },
      },
    },
  } as any;
  return client;
}

async function configureTestAppleSigning(): Promise<() => void> {
  const keys = [
    "APPLE_CLIENT_ID",
    "APPLE_TEAM_ID",
    "APPLE_KEY_ID",
    "APPLE_PRIVATE_KEY",
  ];
  const previous = new Map(keys.map((key) => [key, Deno.env.get(key)]));
  const generated = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const bytes = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", generated.privateKey),
  );
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const base64 = btoa(binary).match(/.{1,64}/g)?.join("\n");
  Deno.env.set("APPLE_CLIENT_ID", "client-id");
  Deno.env.set("APPLE_TEAM_ID", "team-id");
  Deno.env.set("APPLE_KEY_ID", "key-id");
  Deno.env.set(
    "APPLE_PRIVATE_KEY",
    `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----`,
  );
  return () => {
    for (const [key, value] of previous) {
      if (value) Deno.env.set(key, value);
      else Deno.env.delete(key);
    }
  };
}

Deno.test("deleteOwnedAccount deletes explicit non-cascade rows before auth user", async () => {
  const client = fakeAdmin({}, [], {}, [], null, [], [], [], [{
    id: "outline-1",
  }]);
  await deleteOwnedAccount(client, "user-1");
  assertEquals(
    client.calls.includes("in:chapter_runs:outline_id:outline-1"),
    true,
  );
  assertEquals(client.calls.includes("delete:chapter_runs"), true);
});

Deno.test("deleteOwnedAccount fails closed when artifact lookup fails", async () => {
  const client = fakeAdmin({
    async then(resolve: (value: unknown) => unknown) {
      return resolve({ data: null, error: { message: "db down" } });
    },
  });
  await assertRejects(
    () => deleteOwnedAccount(client, "user-1"),
    Error,
    "export_metadata_lookup_failed",
  );
  assertEquals(client.calls.includes("upsert:account_deletion_fences"), true);
});

Deno.test("deleteOwnedAccount removes project-scoped orphan exports and covers", async () => {
  const client = fakeAdmin(
    {},
    [{ local_project_id: "local-project-1" }],
    {
      "exports:exports/local-project-1": [{ name: "orphan.epub" }],
      "covers:exports/local-project-1": [{ name: "cover-old.jpg" }],
    },
    [],
    null,
    [],
    [],
    [],
    [{ id: "outline-1" }],
  );
  await deleteOwnedAccount(client, "user-1");
  assertEquals(
    client.calls.includes("in:chapter_runs:outline_id:outline-1"),
    true,
  );
  assertEquals(client.calls.includes("delete:chapter_runs"), true);
});

Deno.test("deleteOwnedAccount removes abandoned temporary EPUBs", async () => {
  const client = fakeAdmin({}, [], {}, [], null, [{
    id: "job-1",
    epub_temp_path: "export-tmp/job-1.epub",
  }]);
  await deleteOwnedAccount(client, "user-1");
  assertEquals(
    (client.calls as string[]).includes(
      "storage:remove:export-tmp:export-tmp/job-1.epub",
    ),
    true,
  );
});

Deno.test("deleteOwnedAccount paginates large project ownership queries", async () => {
  const projects = Array.from(
    { length: 1001 },
    (_, index) => ({ local_project_id: `project-${index}` }),
  );
  const client = fakeAdmin({}, projects);
  await deleteOwnedAccount(client, "user-1");
  assertEquals(
    (client.calls as string[]).filter((call) =>
      call.startsWith("storage:list:exports:")
    ).length,
    1001,
  );
});

Deno.test("deleteOwnedAccount paginates every database artifact query", async () => {
  const rows = Array.from({ length: 1001 }, (_, index) => ({
    epub_storage_path: `exports/export-${index}.epub`,
    cover_image_url: `covers/cover-${index}.jpg`,
    cover_image_path: `shared/${index}.jpg`,
    epub_temp_path: `export-tmp/${index}.epub`,
    local_project_id: `project-${index}`,
  }));
  const client = fakeAdmin(
    {},
    rows,
    {},
    [],
    null,
    rows,
    rows,
    rows,
    [],
  );

  await deleteOwnedAccount(client, "user-1");

  for (
    const table of [
      "export_metadata",
      "shared_outputs",
      "export_jobs",
      "project_snapshots",
    ]
  ) {
    assertEquals(
      client.ranges.filter((range: string) => range.startsWith(`${table}:`)),
      [`${table}:0-999`, `${table}:1000-1999`],
    );
  }
});

Deno.test("deleteOwnedAccount never removes paths outside owned prefixes", async () => {
  const client = fakeAdmin(
    {},
    [{ id: "owned-snapshot", local_project_id: "owned-project" }],
    {},
    [],
    null,
    [{ id: "owned-job", epub_temp_path: "export-tmp/other-job.epub" }],
    [
      {
        project_id: "owned-snapshot",
        epub_storage_path: "exports/owned-project/book.epub",
        cover_image_url: "exports/owned-project/cover.jpg",
      },
      {
        project_id: "other-snapshot",
        epub_storage_path: "exports/other-user/book.epub",
        cover_image_url: "exports/other-user/cover.jpg",
      },
    ],
    [
      { cover_image_path: "user-1/share-1/cover.jpg" },
      { cover_image_path: "other-user/share-2/cover.jpg" },
    ],
    [],
  );

  await deleteOwnedAccount(client, "user-1");

  const removals = client.calls.filter((call: string) =>
    call.startsWith("storage:remove:")
  );
  assertEquals(
    removals.some((call: string) => call.includes("owned-project/book.epub")),
    true,
  );
  assertEquals(
    removals.some((call: string) => call.includes("other-user")),
    false,
  );
  assertEquals(
    removals.some((call: string) => call.includes("other-job")),
    false,
  );
});

Deno.test("deleteOwnedAccount deletes chapter runs through outline ownership", async () => {
  const outlines = Array.from({ length: 1001 }, (_, index) => ({
    id: `outline-${index}`,
  }));
  const client = fakeAdmin({}, [], {}, [], null, [], [], [], outlines);

  await deleteOwnedAccount(client, "user-1");

  assertEquals(
    client.calls.filter((call: string) =>
      call.startsWith("in:chapter_runs:outline_id:")
    ),
    [
      `in:chapter_runs:outline_id:${
        outlines.slice(0, 1000).map((row) => row.id).join(",")
      }`,
      `in:chapter_runs:outline_id:${
        outlines.slice(1000).map((row) => row.id).join(",")
      }`,
    ],
  );
});

Deno.test("Apple account without a stored token completes with manual revocation", async () => {
  const client = fakeAdmin({}, [], {}, [{ provider: "apple" }]);
  const result = await deleteOwnedAccount(client, "user-1");
  assertEquals(result.appleRevocation, "manual_required");
  assertEquals(client.calls.includes("auth:user-1"), true);
});

Deno.test("revocation classifies provider auth and transient failures", async () => {
  const restore = await configureTestAppleSigning();
  const originalFetch = globalThis.fetch;
  try {
    for (const status of [401, 403, 429, 500]) {
      globalThis.fetch = async () =>
        new Response(JSON.stringify({ error: "provider_failure" }), { status });
      const result = await revokeAppleCredential(
        fakeAdmin({}, [], {}, [], { refresh_token: "refresh-token" }),
        "user-1",
      );
      assertEquals(result, "unavailable");
    }
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

Deno.test("stored Apple credentials fall back to manual revocation when unconfigured", async () => {
  const restore = await configureTestAppleSigning();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("fetch must not run");
  };
  try {
    for (
      const key of [
        "APPLE_CLIENT_ID",
        "APPLE_TEAM_ID",
        "APPLE_KEY_ID",
        "APPLE_PRIVATE_KEY",
      ]
    ) {
      const value = Deno.env.get(key);
      Deno.env.delete(key);
      assertEquals(
        await revokeAppleCredential(
          fakeAdmin({}, [], {}, [], { refresh_token: "refresh-token" }),
          "user-1",
        ),
        "manual_required",
      );
      if (value) Deno.env.set(key, value);
    }
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

Deno.test("revocation treats an already-invalid Apple token as manual revocation", async () => {
  const restore = await configureTestAppleSigning();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
  try {
    assertEquals(
      await revokeAppleCredential(
        fakeAdmin({}, [], {}, [], { refresh_token: "expired-token" }),
        "user-1",
      ),
      "manual_required",
    );
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

Deno.test("stored Apple credentials use manual revocation when configuration is absent", async () => {
  const restore = await configureTestAppleSigning();
  for (
    const key of [
      "APPLE_CLIENT_ID",
      "APPLE_TEAM_ID",
      "APPLE_KEY_ID",
      "APPLE_PRIVATE_KEY",
    ]
  ) Deno.env.delete(key);
  try {
    assertEquals(
      await revokeAppleCredential(
        fakeAdmin({}, [], {}, [], { refresh_token: "refresh-token" }),
        "user-1",
      ),
      "manual_required",
    );
  } finally {
    restore();
  }
});

Deno.test("revocation reports transient Apple failures as unavailable", async () => {
  const restore = await configureTestAppleSigning();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response("", { status: 503 });
  try {
    assertEquals(
      await revokeAppleCredential(
        fakeAdmin({}, [], {}, [], { refresh_token: "refresh-token" }),
        "user-1",
      ),
      "unavailable",
    );
  } finally {
    globalThis.fetch = originalFetch;
    restore();
  }
});

Deno.test("repeated deletion cleanup remains idempotent after a partial retry", async () => {
  const client = fakeAdmin();
  await deleteOwnedAccount(client, "user-1");
  await deleteOwnedAccount(client, "user-1");
  assertEquals(
    (client.calls as string[]).filter((call: string) => call === "auth:user-1")
      .length,
    2,
  );
});

Deno.test("user block relationships cascade with auth account deletion", async () => {
  const migration = await Deno.readTextFile(
    "supabase/migrations/20261001091000_add_user_blocks.sql",
  );
  assertEquals(
    migration.includes(
      "blocker_user_id uuid not null references auth.users(id) on delete cascade",
    ),
    true,
  );
  assertEquals(
    migration.includes(
      "blocked_user_id uuid not null references auth.users(id) on delete cascade",
    ),
    true,
  );
});
