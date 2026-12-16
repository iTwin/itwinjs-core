/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module Tiles
 */

import { MapLayerAccessToken } from "@itwin/core-frontend";
import { ArcGisGenerateTokenOptions, ArcGisOAuth2Token, ArcGisToken, ArcGisTokenGenerator } from "./ArcGisTokenGenerator.js";

interface CachedLegacyTokenEntry {
  token: ArcGisToken;
  passwordVerifier: string;
}

/** @internal */
export class ArcGisTokenManager {
  private static readonly tokenExpiryThreshold = 300000;  // 5 minutes in milliseconds
  private static readonly _browserStorageKey = "arcGisOAuth";
  private static _defaultInstance = new ArcGisTokenManager();

  private _cache = new Map<string, CachedLegacyTokenEntry>();
  private _oauth2Cache: Map<string, ArcGisOAuth2Token> | undefined;
  private _generator: ArcGisTokenGenerator | undefined;
  private _passwordSalt: Uint8Array = ArcGisTokenManager.createPasswordSalt();
  private _cacheGeneration = 0;

  public constructor() {
  }

  private static createPasswordSalt(): Uint8Array {
    const salt = new Uint8Array(32);
    globalThis.crypto.getRandomValues(salt);
    return salt;
  }

  private async computePasswordVerifier(arcGisRestServiceUrl: string, userName: string, password: string): Promise<string> {
    const encodedPayload = new TextEncoder().encode(`${userName}\0${arcGisRestServiceUrl}\0${password}`);
    const data = new Uint8Array(this._passwordSalt.length + encodedPayload.length);
    data.set(this._passwordSalt, 0);
    data.set(encodedPayload, this._passwordSalt.length);
    const digest = new Uint8Array(await globalThis.crypto.subtle.digest("SHA-256", data));
    let hex = "";
    for (const byte of digest) {
      hex += byte.toString(16).padStart(2, "0");
    }
    return hex;
  }

  private static verifiersMatch(first: string, second: string): boolean {
    if (first.length !== second.length) {
      return false;
    }
    let diff = 0;
    for (let i = 0; i < first.length; i++) {
      diff |= first.charCodeAt(i) ^ second.charCodeAt(i);
    }
    return diff === 0;
  }

  public async getClientToken(arcGisRestServiceUrl: string, userName: string, password: string, options: ArcGisGenerateTokenOptions): Promise<ArcGisToken | undefined> {
    if (!this._generator) {
      this._generator = new ArcGisTokenGenerator();
    }

    const generation = this._cacheGeneration;

    // SubtleCrypto only exists in secure contexts. Without it a cached token cannot be tied to the
    // password that obtained it, so request a new token every time instead of caching.
    if (!globalThis.crypto?.subtle) {
      const uncachedToken = await this._generator.generate(arcGisRestServiceUrl, userName, password, options);
      return this._cacheGeneration === generation && uncachedToken?.token ? uncachedToken as ArcGisToken : undefined;
    }

    const tokenCacheKey = `${encodeURIComponent(userName)}@${arcGisRestServiceUrl}`;
    const passwordVerifier = await this.computePasswordVerifier(arcGisRestServiceUrl, userName, password);
    if (this._cacheGeneration !== generation) {
      return undefined;
    }

    // Check in the client-scoped cache and verify the supplied password matches the entry that minted it
    const cachedEntry = this._cache.get(tokenCacheKey);
    if (cachedEntry !== undefined) {
      if (!ArcGisTokenManager.verifiersMatch(cachedEntry.passwordVerifier, passwordVerifier)) {
        this._cache.delete(tokenCacheKey);
      } else if (cachedEntry.token.expires - Date.now() > ArcGisTokenManager.tokenExpiryThreshold) {
        return cachedEntry.token;
      } else {
        this._cache.delete(tokenCacheKey);
      }
    }

    // Nothing valid in cache, generate a new token
    const newToken = await this._generator.generate(arcGisRestServiceUrl, userName, password, options);
    if (this._cacheGeneration !== generation) {
      return undefined;
    }
    if (newToken?.token) {
      const token = newToken as ArcGisToken;
      this._cache.set(tokenCacheKey, { token, passwordVerifier });
      return token;
    }

    return undefined;
  }

  /** Discards every cached legacy (username/password) token, and any still being generated. */
  public clearLegacyTokens(): void {
    this._cache.clear();
    this._cacheGeneration++;
  }

  public invalidateClientToken(token: MapLayerAccessToken): boolean {
    for (const [key, entry] of this._cache) {
      if (entry.token.token === token.token) {
        return this._cache.delete(key);
      }
    }

    return false;
  }

  public getClientOAuth2Token(key: string): ArcGisOAuth2Token | undefined {
    if (this._oauth2Cache === undefined) {
      this._oauth2Cache = new Map<string, ArcGisOAuth2Token>();
    }

    const cachedToken = this._oauth2Cache.get(key);

    // If cached token has expired (or about to expire), invalidate and don't return it.
    if (cachedToken !== undefined && (cachedToken.expiresAt - Date.now() < ArcGisTokenManager.tokenExpiryThreshold)) {
      this._oauth2Cache.delete(key);
      return undefined;
    }

    return cachedToken;
  }

  public invalidateClientOAuth2Token(token: MapLayerAccessToken): boolean {
    if (this._oauth2Cache) {
      for (const [key, value] of this._oauth2Cache) {
        if (value.token === token.token) {
          return this._oauth2Cache.delete(key);
        }
      }
    }

    return false;
  }

  public setClientOAuth2Token(key: string, token: ArcGisOAuth2Token): void {
    if (this._oauth2Cache === undefined) {
      this._oauth2Cache = new Map<string, ArcGisOAuth2Token>();
    }
    this._oauth2Cache.set(key, token);
  }

  public clearAll(): void {
    this._cacheGeneration++;
    this._cache.clear();
    this._passwordSalt = ArcGisTokenManager.createPasswordSalt();
    this._oauth2Cache?.clear();
    this._oauth2Cache = undefined;
    this.clearClientBrowserStorage();
  }

  private clearClientBrowserStorage(): void {
    if (typeof window === "undefined") {
      return;
    }

    try {
      window.sessionStorage?.removeItem(ArcGisTokenManager._browserStorageKey);
      window.localStorage?.removeItem(ArcGisTokenManager._browserStorageKey);
    } catch {
      // Ignore storage availability errors
    }
  }

  public static async getToken(arcGisRestServiceUrl: string, userName: string, password: string, options: ArcGisGenerateTokenOptions): Promise<ArcGisToken | undefined> {
    return ArcGisTokenManager._defaultInstance.getClientToken(arcGisRestServiceUrl, userName, password, options);
  }

  public static invalidateToken(token: MapLayerAccessToken): boolean {
    return ArcGisTokenManager._defaultInstance.invalidateClientToken(token);
  }

  public static getOAuth2Token(key: string): ArcGisOAuth2Token | undefined {
    return ArcGisTokenManager._defaultInstance.getClientOAuth2Token(key);
  }

  public static invalidateOAuth2Token(token: MapLayerAccessToken) {
    return ArcGisTokenManager._defaultInstance.invalidateClientOAuth2Token(token);
  }

  public static setOAuth2Token(key: string, token: ArcGisOAuth2Token) {
    ArcGisTokenManager._defaultInstance.setClientOAuth2Token(key, token);
  }

  public static loadFromBrowserStorage() {
    // OAuth2 tokens are retained strictly in memory; browser storage persistence is intentionally disabled.
  }

  public static saveToBrowserStorage() {
    // OAuth2 tokens are retained strictly in memory; browser storage persistence is intentionally disabled.
  }

}
