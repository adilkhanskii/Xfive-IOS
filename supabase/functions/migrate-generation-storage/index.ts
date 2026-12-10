import { createClient } from "@supabase/supabase-js";
import { createMigrateGenerationStorageHandler } from "./handler.mjs";

// verify_jwt = false (config.toml), как у других служебных функций: вызывает
// оператор с Authorization: Bearer <SUPABASE_SERVICE_ROLE_KEY> или ночная
// задача pg_cron с X-X5-Reconcile-Secret (GENERATION_STORAGE_CRON_SECRET),
// сверка в handler. Ключи Bunny — из секретов функции (Deno.env).
const supabaseURL = requiredEnvironment("SUPABASE_URL").replace(/\/+$/, "");
const serviceRoleKey = requiredEnvironment("SUPABASE_SERVICE_ROLE_KEY");
const admin = createClient(supabaseURL, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

type AssetQuery = {
  buckets: string[];
  after: string;
  limit?: number;
  // Голос/видео: только строки старше N дней (created_at < before).
  before?: string | null;
};
type Row = Record<string, unknown>;

Deno.serve(createMigrateGenerationStorageHandler({
  supabaseURL,
  serviceRoleKey,
  getEnv: (name: string) => Deno.env.get(name),
  fetchImpl: fetch,
  // Порциями по id: переведённые строки (bucket_id = bunny-…) сюда уже не
  // попадают, поэтому повторный вызов продолжает с места.
  listAssets: async ({ buckets, after, limit, before }: AssetQuery) => {
    let query = admin
      .from("generated_assets")
      .select("id, user_id, bucket_id, object_path, source_id")
      .in("bucket_id", buckets);
    if (after) query = query.gt("id", after);
    if (before) query = query.lt("created_at", before);
    const { data, error } = await query.order("id").limit(limit ?? 100);
    if (error) throw new Error("generated_assets_list_failed");
    return (data ?? []) as unknown as Row[];
  },
  countAssets: async ({ buckets, after, before }: AssetQuery) => {
    let query = admin
      .from("generated_assets")
      .select("id", { count: "exact", head: true })
      .in("bucket_id", buckets);
    if (after) query = query.gt("id", after);
    if (before) query = query.lt("created_at", before);
    const { count, error } = await query;
    if (error || typeof count !== "number") {
      throw new Error("generated_assets_count_failed");
    }
    return count;
  },
  // Образцы голосов: у них нет generated_assets, путь — user_voices.sample_path.
  listVoiceSamples: async (
    { after, limit }: { after: string; limit?: number },
  ) => {
    let query = admin
      .from("user_voices")
      .select("id, user_id, sample_path")
      .not("sample_path", "is", null);
    if (after) query = query.gt("id", after);
    const { data, error } = await query.order("id").limit(limit ?? 100);
    if (error) throw new Error("user_voices_list_failed");
    return (data ?? []) as unknown as Row[];
  },
  countVoiceSamples: async ({ after }: { after: string }) => {
    let query = admin
      .from("user_voices")
      .select("id", { count: "exact", head: true })
      .not("sample_path", "is", null);
    if (after) query = query.gt("id", after);
    const { count, error } = await query;
    if (error || typeof count !== "number") {
      throw new Error("user_voices_count_failed");
    }
    return count;
  },
  // Уже перенесённые (bunny-) голос/видео, у которых копия ещё в Supabase:
  // storage.objects наружу не открыт — RPC из миграции 20261211120000.
  listSupabaseCopies: async ({ buckets, after, limit, before }: AssetQuery) => {
    const { data, error } = await admin.rpc(
      "generation_storage_supabase_copies",
      {
        p_buckets: buckets,
        p_before: before || null,
        p_after: after || null,
        p_limit: limit ?? 100,
      },
    );
    const result = data as { status?: string; rows?: Row[] } | null;
    if (error || result?.status !== "ok" || !Array.isArray(result.rows)) {
      throw new Error("supabase_copies_list_failed");
    }
    return result.rows;
  },
  selectIn: async (
    table: string,
    columns: string,
    column: string,
    values: string[],
  ) => {
    const { data, error } = await admin
      .from(table)
      .select(columns)
      .in(column, values);
    if (error) throw new Error(`${table}_select_failed`);
    return (data ?? []) as unknown as Row[];
  },
  // Листинг папки через Storage API: storage.objects наружу не открыт, а
  // metadata.size здесь тот же.
  listFolder: async (bucket: string, folder: string) => {
    const { data, error } = await admin.storage.from(bucket).list(folder, {
      limit: 1000,
      sortBy: { column: "name", order: "asc" },
    });
    if (error || !data) throw new Error("supabase_list_failed");
    // У папок в листинге id = null — берём только файлы.
    return data.filter((item) => item.id).map((item) => ({
      name: item.name,
      size: Number(item.metadata?.size ?? 0),
    }));
  },
}));

function requiredEnvironment(name: string): string {
  const value = String(Deno.env.get(name) || "").trim();
  if (!value) throw new Error(`${name.toLowerCase()}_missing`);
  return value;
}
