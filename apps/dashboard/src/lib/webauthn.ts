// Minimal WebAuthn browser helpers used for passkey registration and sign-in.

function base64UrlToBuffer(value: string): ArrayBuffer {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

  return bytes.buffer;
}

function bufferToBase64Url(value: ArrayBuffer | Uint8Array): string {
  const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function passkeysSupported(): boolean {
  return typeof window !== 'undefined' && typeof window.PublicKeyCredential !== 'undefined' && typeof navigator !== 'undefined' && Boolean(navigator.credentials);
}

export type RegistrationOptionsJson = {
  challenge: string;
  rp: { name: string; id: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: string; alg: number }>;
  timeout?: number;
  attestation?: string;
  authenticatorSelection?: { residentKey?: string; userVerification?: string; authenticatorAttachment?: string };
  excludeCredentials?: Array<{ type: string; id: string; transports?: string[] }>;
};

export type RegistrationCredentialJson = {
  id: string;
  type: string;
  response: { clientDataJSON: string; attestationObject: string; transports?: string[] };
};

export async function createPasskeyCredential(options: RegistrationOptionsJson): Promise<RegistrationCredentialJson> {
  const publicKey: PublicKeyCredentialCreationOptions = {
    challenge: base64UrlToBuffer(options.challenge),
    rp: options.rp,
    user: {
      id: base64UrlToBuffer(options.user.id),
      name: options.user.name,
      displayName: options.user.displayName,
    },
    pubKeyCredParams: options.pubKeyCredParams.map((p) => ({ type: 'public-key', alg: p.alg })),
    timeout: options.timeout,
    attestation: (options.attestation as AttestationConveyancePreference | undefined) ?? 'none',
    authenticatorSelection: options.authenticatorSelection as AuthenticatorSelectionCriteria | undefined,
    excludeCredentials: (options.excludeCredentials ?? []).map((cred) => ({
      type: 'public-key' as const,
      id: base64UrlToBuffer(cred.id),
      transports: cred.transports as AuthenticatorTransport[] | undefined,
    })),
  };
  const credential = (await navigator.credentials.create({ publicKey })) as PublicKeyCredential | null;
  if (!credential) throw new Error('Passkey creation was cancelled.');
  const response = credential.response as AuthenticatorAttestationResponse;
  const transports = typeof response.getTransports === 'function' ? response.getTransports() : undefined;

  return {
    id: credential.id,
    type: credential.type,
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      attestationObject: bufferToBase64Url(response.attestationObject),
      ...(transports ? { transports } : {}),
    },
  };
}

export type AssertionOptionsJson = {
  challenge: string;
  rpId: string;
  timeout?: number;
  userVerification?: string;
  allowCredentials?: Array<{ type: string; id: string; transports?: string[] }>;
};

export type AssertionCredentialJson = {
  id: string;
  type: string;
  response: { clientDataJSON: string; authenticatorData: string; signature: string; userHandle: string | null };
};

export async function getPasskeyAssertion(options: AssertionOptionsJson): Promise<AssertionCredentialJson> {
  const publicKey: PublicKeyCredentialRequestOptions = {
    challenge: base64UrlToBuffer(options.challenge),
    rpId: options.rpId,
    timeout: options.timeout,
    userVerification: (options.userVerification as UserVerificationRequirement | undefined) ?? 'preferred',
    allowCredentials: (options.allowCredentials ?? []).map((cred) => ({
      type: 'public-key' as const,
      id: base64UrlToBuffer(cred.id),
      transports: cred.transports as AuthenticatorTransport[] | undefined,
    })),
  };
  const credential = (await navigator.credentials.get({ publicKey })) as PublicKeyCredential | null;
  if (!credential) throw new Error('Passkey sign-in was cancelled.');
  const response = credential.response as AuthenticatorAssertionResponse;

  return {
    id: credential.id,
    type: credential.type,
    response: {
      clientDataJSON: bufferToBase64Url(response.clientDataJSON),
      authenticatorData: bufferToBase64Url(response.authenticatorData),
      signature: bufferToBase64Url(response.signature),
      userHandle: response.userHandle ? bufferToBase64Url(response.userHandle) : null,
    },
  };
}
