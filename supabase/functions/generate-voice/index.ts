// Authenticated client entrypoint for official MiniMax voice jobs.
// Required provider env: MINIMAX_API_KEY.
// Optional premium env: ELEVENLABS_API_KEY (tier "premium", eleven_v3).
// Без него премиум отвечает premium_unavailable без списания.
// FAL_KEY is read only to let already-bound legacy queue jobs finish.
// Required env: SUPABASE_URL, SUPABASE_ANON_KEY,
// SUPABASE_SERVICE_ROLE_KEY.

import { VoiceGenerationBackend } from "./backend.mjs";
import { FalVoiceQueueProvider } from "./fal-provider.mjs";
import { DirectVoiceProvider } from "./direct-provider.mjs";
import { ElevenLabsVoiceProvider } from "./elevenlabs-provider.mjs";
import { createGenerateVoiceHandler } from "./handler.mjs";
import { isPremadeVoice } from "./contract.mjs";
import { ElevenLabsVoicesClient } from "../voice-studio/elevenlabs-voices.mjs";
import {
  captureVoiceSample,
  createVoiceSleeper,
  VoiceSampleStorage,
} from "../_shared/voice-sleep.mjs";
import { ElevenLabsVoiceProviderError } from "./elevenlabs-provider.mjs";
import { readGenerationStorage } from "../_shared/generation-storage.mjs";

const supabaseURL = requiredEnvironment("SUPABASE_URL");
const anonKey = requiredEnvironment("SUPABASE_ANON_KEY");
const serviceRoleKey = requiredEnvironment("SUPABASE_SERVICE_ROLE_KEY");
const falKey = Deno.env.get("FAL_KEY") || "";
const minimaxKey = Deno.env.get("MINIMAX_API_KEY") || "";
const elevenLabsKey = Deno.env.get("ELEVENLABS_API_KEY") || "";
const backend = new VoiceGenerationBackend({
  supabaseURL,
  serviceRoleKey,
  generationStorage: () =>
    readGenerationStorage((name: string) => Deno.env.get(name)),
});
const provider = falKey.trim()
  ? new FalVoiceQueueProvider({ apiKey: falKey })
  : null;
const directProvider = minimaxKey.trim()
  ? new DirectVoiceProvider({ minimaxKey })
  : null;
const premiumProvider = elevenLabsKey.trim()
  ? new ElevenLabsVoiceProvider({ apiKey: elevenLabsKey })
  : null;
// «Голос спит»: свой голос будим из записи X5 прямо перед озвучкой.
const sleeper = elevenLabsKey.trim()
  ? createVoiceSleeper({
    rpc: (name: string, params: Record<string, unknown>) =>
      backend.rpc(name, params),
    voices: new ElevenLabsVoicesClient({ apiKey: elevenLabsKey }),
    storage: new VoiceSampleStorage({
      supabaseURL,
      serviceRoleKey,
      generationStorage: () =>
        readGenerationStorage((name: string) => Deno.env.get(name)),
    }),
    capture: (voiceID: string) =>
      captureVoiceSample({ apiKey: elevenLabsKey, voiceID }),
    log: (...parts: unknown[]) => console.log(...parts),
  })
  : null;
const isPremium = (tier: unknown) => tier === "premium";

// Постоянный id своего голоса → текущий id у ElevenLabs (спит — будим).
// Не вышло разбудить — обычный отказ провайдера: кредиты вернутся.
async function liveVoiceInput(
  input: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const voice = String(input.voice || "");
  const userID = String(input.userID || "");
  if (!isPremium(input.tier) || !sleeper || !userID || isPremadeVoice(voice)) {
    return input;
  }
  try {
    return { ...input, voice: await sleeper.ensureAwake(userID, voice) };
  } catch (error) {
    console.warn("generate-voice: wake failed", (error as Error)?.message);
    throw new ElevenLabsVoiceProviderError("elevenlabs_rejected");
  }
}
const providerForTier = (tier: unknown) =>
  isPremium(tier) ? premiumProvider : directProvider;

Deno.serve(createGenerateVoiceHandler({
  verifyUser,
  providerConfigured: (tier?: string) => providerForTier(tier) !== null,
  directProviderConfigured: (tier?: string) => providerForTier(tier) !== null,
  generateDirect: async (
    parameters: { input: Record<string, unknown>; userID?: string },
  ) => {
    const input = await liveVoiceInput({
      ...parameters.input,
      userID: parameters.userID,
    });
    delete input.userID;
    return providerForTier(input.tier)!.generate({ input });
  },
  ownsVoice: async (
    { userID, voiceID }: { userID: string; voiceID: string },
  ) => {
    const result = await backend.rpc("user_voice_owned", {
      p_user_id: userID,
      p_provider_voice_id: voiceID,
    });
    return result?.owned === true;
  },
  lookupGeneration: (parameters: Record<string, unknown>) =>
    backend.rpc("lookup_voice_generation_request", parameters),
  claimGeneration: (parameters: Record<string, unknown>) =>
    backend.rpc("claim_voice_generation_request", parameters),
  buildWebhookURL: ({
    claimToken,
    attempt,
  }: {
    claimToken: string;
    attempt: number;
  }) => {
    const url = new URL(
      `${supabaseURL}/functions/v1/voice-generation-webhook`,
    );
    url.searchParams.set("claim", claimToken);
    url.searchParams.set("attempt", String(attempt));
    return url.toString();
  },
  submitGeneration: (
    parameters: { input: Record<string, unknown>; webhookURL: string },
  ) => provider!.submit(parameters),
  bindProvider: (parameters: Record<string, unknown>) =>
    backend.rpc("bind_voice_generation_provider_request", parameters),
  markSubmissionAmbiguous: (parameters: Record<string, unknown>) =>
    backend.rpc("mark_voice_generation_submission_ambiguous", parameters),
  markSubmissionRejected: (parameters: Record<string, unknown>) =>
    backend.rpc("mark_voice_generation_submission_rejected", parameters),
  getProviderStatus: (parameters: { requestID: string }) =>
    provider!.status(parameters),
  getProviderResult: (parameters: { requestID: string }) =>
    provider!.result(parameters),
  storeAudio: (
    parameters: {
      audioURL: string;
      userID: string;
      requestKey: string;
      attempt: number;
    },
  ) => backend.storeAudio(parameters),
  completeByProvider: async (parameters: Record<string, unknown>) => {
    const outcome = await backend.rpc(
      "complete_voice_generation_by_provider",
      parameters,
    );
    await backend.promoteCompletedResult(parameters, outcome);
    return outcome;
  },
  getByProvider: (parameters: Record<string, unknown>) =>
    backend.rpc("get_voice_generation_by_provider", parameters),
  failByProvider: (parameters: Record<string, unknown>) =>
    backend.rpc("fail_voice_generation_by_provider", parameters),
  failGeneration: (parameters: Record<string, unknown>) =>
    backend.rpc("fail_voice_generation_request", parameters),
  deleteAudio: (path: string) => backend.deleteAudio(path),
  signAudio: (path: string) => backend.signStoredAudio(path),
  assetForObject: (_userID: string, path: string) =>
    backend.assetForObject(path),
  recordProviderHealth: (
    success: boolean,
    errorCode: string | null = null,
    tier: string = "standard",
  ) =>
    backend.rpc("record_ai_provider_health", {
      p_provider: isPremium(tier) ? "elevenlabs" : "minimax",
      p_capability: "voice",
      p_success: success,
      p_model: isPremium(tier) ? "eleven_v3" : "speech-2.8-turbo",
      p_error_code: errorCode,
    }),
}));

async function verifyUser(
  authorization: string,
): Promise<{ id: string } | null> {
  const response = await fetch(`${supabaseURL}/auth/v1/user`, {
    headers: {
      "Authorization": authorization,
      "apikey": anonKey,
      "Cache-Control": "no-store",
    },
  }).catch(() => null);
  if (!response?.ok) return null;
  const payload: unknown = await response.json().catch(() => null);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return null;
  }
  const id = String((payload as { id?: unknown }).id || "");
  return /^[0-9a-f-]{36}$/i.test(id) ? { id } : null;
}

function requiredEnvironment(name: string): string {
  const value = String(Deno.env.get(name) || "").trim();
  if (!value) throw new Error(`${name.toLowerCase()}_missing`);
  return value;
}
