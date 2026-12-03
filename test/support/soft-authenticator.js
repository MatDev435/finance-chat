/**
 * A software passkey authenticator for the tests: real P-256 keys, real
 * signatures and the same JSON the browser sends (navigator.credentials
 * create/get followed by toJSON()). Attestation "none", like every passkey
 * provider when the site does not ask for attestation.
 */
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';

const FLAGS = { UP: 0x01, UV: 0x04, BE: 0x08, BS: 0x10, AT: 0x40 };
const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
const sha256 = (data) => createHash('sha256').update(data).digest();

function counterBytes(value) {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32BE(value);
  return buffer;
}

function coseKey(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  // kty EC2, alg ES256, crv P-256, x, y.
  return isoCBOR.encode(new Map([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x, 'base64url')], [-3, Buffer.from(jwk.y, 'base64url')]]));
}

export function createSoftAuthenticator({ synced = true } = {}) {
  const credentials = new Map();

  function clientData(type, challenge, origin) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  return {
    credentials,

    /** navigator.credentials.create({ publicKey: options }) at `origin`. */
    create(options, { origin, userVerified = true, rpId = options.rp.id } = {}) {
      const excluded = new Set((options.excludeCredentials ?? []).map((item) => item.id));
      for (const [id, credential] of credentials) {
        if (excluded.has(id) && credential.rpId === rpId) throw Object.assign(new Error('InvalidStateError'), { name: 'InvalidStateError' });
      }
      const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const id = randomBytes(16);
      const flags = FLAGS.UP | FLAGS.AT | (userVerified ? FLAGS.UV : 0) | (synced ? FLAGS.BE | FLAGS.BS : 0);
      const credentialIdLength = Buffer.alloc(2);
      credentialIdLength.writeUInt16BE(id.length);
      const authData = Buffer.concat([sha256(rpId), Buffer.from([flags]), counterBytes(0), Buffer.alloc(16), credentialIdLength, id, coseKey(publicKey)]);
      const attestationObject = isoCBOR.encode(new Map([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]]));
      credentials.set(b64(id), { privateKey, rpId, userHandle: options.user.id, counter: 0 });
      return {
        id: b64(id),
        rawId: b64(id),
        type: 'public-key',
        response: {
          clientDataJSON: b64(clientData('webauthn.create', options.challenge, origin)),
          attestationObject: b64(attestationObject),
          transports: ['hybrid', 'internal'],
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },

    /** navigator.credentials.get({ publicKey: options }) at `origin`, with the given (or the first fitting) passkey. */
    get(options, { origin, credentialId, userVerified = true, rpId = options.rpId } = {}) {
      const allowed = (options.allowCredentials ?? []).map((item) => item.id);
      const id = credentialId ?? [...credentials].find(([key, credential]) => credential.rpId === rpId && (!allowed.length || allowed.includes(key)))?.[0];
      const credential = credentials.get(id);
      if (!credential) throw Object.assign(new Error('NotAllowedError'), { name: 'NotAllowedError' });
      if (!synced) credential.counter += 1;
      const flags = FLAGS.UP | (userVerified ? FLAGS.UV : 0) | (synced ? FLAGS.BE | FLAGS.BS : 0);
      const authenticatorData = Buffer.concat([sha256(credential.rpId), Buffer.from([flags]), counterBytes(credential.counter)]);
      const clientDataJSON = clientData('webauthn.get', options.challenge, origin);
      const signature = sign('sha256', Buffer.concat([authenticatorData, sha256(clientDataJSON)]), credential.privateKey);
      return {
        id,
        rawId: id,
        type: 'public-key',
        response: {
          clientDataJSON: b64(clientDataJSON),
          authenticatorData: b64(authenticatorData),
          signature: b64(signature),
          userHandle: credential.userHandle,
        },
        clientExtensionResults: {},
        authenticatorAttachment: 'platform',
      };
    },
  };
}
