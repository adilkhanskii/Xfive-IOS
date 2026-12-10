import {
  downloadFalAudio,
  readBoundedMP3Response,
  validateMP3Bytes,
  voiceAudioObjectPath,
} from "./storage.mjs";
import {
  bunnyAliasFor,
  deleteBunnyObjects,
  downloadBunnyObject,
  promoteAssetsToBunny,
  readGenerationStorage,
  shouldFallBackToBunny,
  signBunnyObjectURL,
  statBunnyObject,
  uploadBunnyObject,
} from "../_shared/generation-storage.mjs";

const RESULT_BUCKET = "voice-generation-results";
const SIGNED_URL_TTL_SECONDS = 60 * 60;
const NO_BUNNY = readGenerationStorage(() => "");
const COMPLETED_STATUSES = new Set([
  "completed",
  "already_completed",
  "succeeded",
]);

export class VoiceGenerationBackend {
  constructor({
    supabaseURL,
    serviceRoleKey,
    fetchImpl = fetch,
    // Функция: флаг GENERATION_STORAGE и секреты Bunny читаем при каждом вызове.
    generationStorage = () => NO_BUNNY,
  }) {
    this.supabaseURL = String(supabaseURL || "").replace(/\/+$/, "");
    this.serviceRoleKey = String(serviceRoleKey || "").trim();
    this.fetchImpl = fetchImpl;
    this.generationStorage = generationStorage;
    if (!/^https:\/\//i.test(this.supabaseURL) || !this.serviceRoleKey) {
      throw new Error("voice_backend_not_configured");
    }
  }

  async rpc(name, parameters) {
    const response = await this.fetchImpl(
      `${this.supabaseURL}/rest/v1/rpc/${encodeURIComponent(name)}`,
      {
        method: "POST",
        headers: {
          ...this.#serviceHeaders(),
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
        body: JSON.stringify(parameters),
      },
    );
    const payload = await response.json().catch(() => null);
    if (!response.ok || !payload || typeof payload !== "object") {
      throw new Error(`voice_rpc_${name}_failed_${response.status}`);
    }
    return payload;
  }

  /**
   * @param {{
   *   audioURL?: string,
   *   audioBytes?: Uint8Array | ArrayBuffer,
   *   audioMimeType?: string,
   *   userID: string,
   *   requestKey: string,
   *   attempt: number
   * }} input
   */
  async storeAudio({
    audioURL,
    audioBytes,
    audioMimeType,
    userID,
    requestKey,
    attempt,
  }) {
    const audio = audioBytes
      ? await validateMP3Bytes(audioBytes)
      : await downloadFalAudio({
        audioURL,
        fetchImpl: this.fetchImpl,
      });
    if (audioMimeType && audioMimeType !== "audio/mpeg") {
      throw new Error("audio_format_invalid");
    }
    const path = voiceAudioObjectPath({
      userID,
      requestKey,
      attempt,
    });
    const storage = this.generationStorage();
    if (storage.writesToBunny(RESULT_BUCKET) && storage.bunny) {
      await this.#storeInBunny(storage.bunny, path, audio);
      return {
        path,
        mimeType: audio.mimeType,
        sha256: audio.sha256,
        storage: "bunny",
      };
    }
    const upload = await this.fetchImpl(
      `${this.supabaseURL}/storage/v1/object/${RESULT_BUCKET}/${
        encodeStoragePath(path)
      }`,
      {
        method: "POST",
        headers: {
          ...this.#serviceHeaders(),
          "Content-Type": audio.mimeType,
          "cache-control": "3600",
          "x-upsert": "false",
        },
        body: Uint8Array.from(audio.bytes).buffer,
      },
    );
    if (!upload.ok && upload.status !== 409) {
      throw new Error(`voice_result_upload_failed_${upload.status}`);
    }
    if (upload.status === 409) {
      const existing = await this.#downloadStored(path);
      if (existing.sha256 !== audio.sha256) {
        throw new Error("voice_result_existing_object_conflict");
      }
    }
    return {
      path,
      mimeType: audio.mimeType,
      sha256: audio.sha256,
    };
  }

  async deleteAudio(path) {
    if (!path) return;
    const storage = this.generationStorage();
    let bunnyError = null;
    if (storage.bunny) {
      // Файл мог лечь в Bunny — удаляем и там (404 = уже нет).
      await deleteBunnyObjects({
        config: storage.bunny,
        bucket: RESULT_BUCKET,
        paths: [path],
        fetchImpl: this.fetchImpl,
      }).catch((error) => {
        bunnyError = error;
      });
    }
    await this.#deleteFromSupabase(path);
    if (bunnyError) throw bunnyError;
  }

  async #deleteFromSupabase(path) {
    const response = await this.fetchImpl(
      `${this.supabaseURL}/storage/v1/object/${RESULT_BUCKET}`,
      {
        method: "DELETE",
        headers: {
          ...this.#serviceHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ prefixes: [path] }),
      },
    );
    if (!response.ok) {
      throw new Error(`voice_result_cleanup_failed_${response.status}`);
    }
  }

  /**
   * Подпись готовой озвучки. С настроенным Bunny сперва смотрим строку галереи:
   * метка bunny- значит, что файл в Bunny. Без Bunny — ровно как раньше.
   * @param {string} path
   */
  async signStoredAudio(path) {
    const storage = this.generationStorage();
    if (storage.bunny) {
      const asset = await this.rpc("generated_asset_by_object_service", {
        p_bucket_id: bunnyAliasFor(RESULT_BUCKET),
        p_object_path: path,
      }).catch(() => null);
      if (asset?.status === "found") {
        // iOS 1.1.22 принимает только ссылку Supabase: пока N > 0 и копия
        // там не удалена — отдаём её, иначе Bunny.
        return storage.prefersSupabaseCopy(RESULT_BUCKET)
          ? await this.signAudio(path, { bunnyIfMissing: true })
          : await this.#signBunny(path);
      }
    }
    return await this.signAudio(path);
  }

  /**
   * Строка галереи для файла: сначала с меткой bunny-, потом с бакетом Supabase.
   * @param {string} path
   */
  async assetForObject(path) {
    const buckets = this.generationStorage().bunny
      ? [bunnyAliasFor(RESULT_BUCKET), RESULT_BUCKET]
      : [RESULT_BUCKET];
    let asset = null;
    for (const bucket of buckets) {
      asset = await this.rpc("generated_asset_by_object_service", {
        p_bucket_id: bucket,
        p_object_path: path,
      });
      if (asset?.status === "found") return asset;
    }
    return asset;
  }

  /**
   * После завершения триггер создал строку галереи с бакетом Supabase;
   * если файл писали в Bunny — ставим метку bunny-. Сбой только логируем:
   * подпись всё равно найдёт файл в Bunny.
   * @param {Record<string, unknown>} parameters
   * @param {Record<string, unknown> | null} outcome
   */
  async promoteCompletedResult(parameters, outcome) {
    const storage = this.generationStorage();
    const manifest = parameters?.p_result_manifest;
    const path = String(manifest?.object?.path || "");
    if (
      !storage.writesToBunny(RESULT_BUCKET) || !path ||
      !COMPLETED_STATUSES.has(String(outcome?.status || ""))
    ) {
      return;
    }
    await promoteAssetsToBunny({
      supabaseURL: this.supabaseURL,
      serviceRoleKey: this.serviceRoleKey,
      userID: String(parameters?.p_user_id || ""),
      bucket: RESULT_BUCKET,
      paths: [path],
      fetchImpl: this.fetchImpl,
    }).catch((error) => {
      console.error(JSON.stringify({
        event: "voice_generation_asset_promote_failed",
        reason: error instanceof Error ? error.message : "unknown",
      }));
    });
  }

  /** @param {string} path @param {{bunnyIfMissing?: boolean}} [options] */
  async signAudio(path, { bunnyIfMissing = false } = {}) {
    const response = await this.fetchImpl(
      `${this.supabaseURL}/storage/v1/object/sign/${RESULT_BUCKET}/${
        encodeStoragePath(path)
      }`,
      {
        method: "POST",
        headers: {
          ...this.#serviceHeaders(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ expiresIn: SIGNED_URL_TTL_SECONDS }),
      },
    );
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      // Файла нет в Supabase — он уже в Bunny: метку ещё не переставили или
      // копию в Supabase уже удалили (bunnyIfMissing — строка с меткой bunny-).
      const missing = response.status === 400 || response.status === 404;
      if (
        (bunnyIfMissing && missing) ||
        shouldFallBackToBunny(
          response.status,
          RESULT_BUCKET,
          this.generationStorage(),
        )
      ) {
        return await this.#signBunny(path);
      }
      throw new Error(`voice_result_sign_failed_${response.status}`);
    }
    const signedPath = String(payload?.signedURL || payload?.signedUrl || "");
    if (!signedPath) throw new Error("voice_result_sign_missing_url");
    const signedURL = /^https?:\/\//i.test(signedPath) ? signedPath : new URL(
      signedPath.startsWith("/storage/v1/")
        ? signedPath
        : `/storage/v1${signedPath.startsWith("/") ? "" : "/"}${signedPath}`,
      this.supabaseURL,
    ).toString();
    return {
      signedURL,
      expiresAt: new Date(
        Date.now() + SIGNED_URL_TTL_SECONDS * 1_000,
      ).toISOString(),
    };
  }

  // Bunny перезаписывает файл молча, поэтому сначала проверяем, не положил ли
  // его уже параллельный вебхук: тот же файл — ок, другой — отказ, как с 409.
  async #storeInBunny(config, path, audio) {
    const existing = await statBunnyObject({
      config,
      bucket: RESULT_BUCKET,
      path,
      fetchImpl: this.fetchImpl,
    });
    if (!existing) {
      await uploadBunnyObject({
        config,
        bucket: RESULT_BUCKET,
        path,
        bytes: audio.bytes,
        sha256: audio.sha256,
        fetchImpl: this.fetchImpl,
      });
      return;
    }
    let sha256 = existing.sha256;
    if (!sha256) {
      const response = await downloadBunnyObject({
        config,
        bucket: RESULT_BUCKET,
        path,
        fetchImpl: this.fetchImpl,
      });
      sha256 = (await readBoundedMP3Response(response)).sha256;
    }
    if (sha256 !== audio.sha256) {
      throw new Error("voice_result_existing_object_conflict");
    }
  }

  async #signBunny(path) {
    const storage = this.generationStorage();
    if (!storage.bunny) throw new Error("voice_result_bunny_not_configured");
    return await signBunnyObjectURL({
      config: storage.bunny,
      bucket: RESULT_BUCKET,
      path,
      expiresIn: SIGNED_URL_TTL_SECONDS,
    });
  }

  async #downloadStored(path) {
    const response = await this.fetchImpl(
      `${this.supabaseURL}/storage/v1/object/authenticated/${RESULT_BUCKET}/${
        encodeStoragePath(path)
      }`,
      {
        headers: {
          ...this.#serviceHeaders(),
          "Accept": "audio/mpeg,application/octet-stream",
        },
        redirect: "manual",
      },
    );
    if (!response.ok) {
      throw new Error(
        `voice_result_existing_download_failed_${response.status}`,
      );
    }
    return await readBoundedMP3Response(response);
  }

  #serviceHeaders() {
    return {
      "apikey": this.serviceRoleKey,
      "Authorization": `Bearer ${this.serviceRoleKey}`,
    };
  }
}

export function encodeStoragePath(path) {
  return String(path || "").split("/").map(encodeURIComponent).join("/");
}
