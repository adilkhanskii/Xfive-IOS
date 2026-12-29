import { VoiceGenerationBackend } from "../generate-voice/backend.mjs";
import {
  createAccountDeletionCleanupHandler,
  deleteBunnyUserFolders,
} from "./handler.mjs";
import {
  bunnyDeleteVideo,
  bunnyEnvFromDeno,
  normalizeBunnyConfig,
} from "../_shared/bunny-stream.mjs";
import { readGenerationStorage } from "../_shared/generation-storage.mjs";

const supabaseURL = requiredEnvironment("SUPABASE_URL");
const serviceRoleKey = requiredEnvironment("SUPABASE_SERVICE_ROLE_KEY");
const cronSecret = requiredEnvironment("ACCOUNT_DELETION_CLEANUP_SECRET");
const backend = new VoiceGenerationBackend({
  supabaseURL,
  serviceRoleKey,
});

Deno.serve(createAccountDeletionCleanupHandler({
  cronSecret,
  logger: console,
  claimJob: (parameters: Record<string, unknown>) =>
    backend.rpc("claim_account_deletion_job", parameters),
  listFiles: (parameters: Record<string, unknown>) =>
    backend.rpc("list_account_deletion_files", parameters),
  recordCleanupPass: (parameters: Record<string, unknown>) =>
    backend.rpc("record_account_deletion_cleanup_pass", parameters),
  releaseJob: (parameters: Record<string, unknown>) =>
    backend.rpc("release_account_deletion_job", parameters),
  deletePaths,
  deleteStreamVideo,
  // Файлы пользователя в Bunny (голос, видео, картинки, образцы голоса).
  deleteBunnyUserFiles: (userID: string) =>
    deleteBunnyUserFolders({
      storage: readGenerationStorage((name: string) => Deno.env.get(name)),
      userID,
    }),
}));

async function deletePaths(bucket: string, paths: string[]): Promise<void> {
  const response = await fetch(
    `${supabaseURL}/storage/v1/object/${bucket}`,
    {
      method: "DELETE",
      headers: {
        "apikey": serviceRoleKey,
        "Authorization": `Bearer ${serviceRoleKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ prefixes: paths }),
      signal: AbortSignal.timeout(20_000),
    },
  );
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error(`account_deletion_storage_failed_${response.status}`);
  }
}

async function deleteStreamVideo(videoID: string): Promise<void> {
  const config = normalizeBunnyConfig(
    bunnyEnvFromDeno((name: string) => Deno.env.get(name)),
  );
  if (!config) throw new Error("account_deletion_stream_config_missing");
  // 404 считается успехом: ролика уже нет.
  if (!await bunnyDeleteVideo(fetch, config, videoID)) {
    throw new Error("account_deletion_stream_failed");
  }
}

function requiredEnvironment(name: string): string {
  const value = String(Deno.env.get(name) || "").trim();
  if (!value) throw new Error(`${name.toLowerCase()}_missing`);
  return value;
}
