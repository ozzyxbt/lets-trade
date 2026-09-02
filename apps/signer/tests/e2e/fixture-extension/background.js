let observation = {
  secretHelloCount: 0,
  secretSenderValidated: false,
  resumeCount: 0,
  resumeSenderUrlValidated: false,
  sender: null,
  currentFrame: null,
};

function errorResponse() {
  return {
    protocol: 'desk-trusted-wallet',
    version: 1,
    type: 'TRUSTED_SIGNER_ERROR',
    ok: false,
    code: 'CAPABILITY_UNAVAILABLE',
  };
}

function exactKeys(value, expected) {
  return (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).sort().join('\u0000') === [...expected].sort().join('\u0000')
  );
}

function lowerHex(bytes) {
  let result = '';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

async function capabilityDigest(capability) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(capability));
  return lowerHex(new Uint8Array(digest));
}

function senderRecord(sender) {
  return {
    origin: sender.origin ?? null,
    tabId: sender.tab?.id ?? null,
    documentId: sender.documentId ?? null,
    frameId: sender.frameId ?? null,
    documentLifecycle: sender.documentLifecycle ?? null,
  };
}

chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (
    exactKeys(message, ['protocol', 'version', 'type', 'capability']) &&
    message.protocol === 'desk-trusted-wallet' &&
    message.version === 1 &&
    message.type === 'TRUSTED_SIGNER_SECRET_HELLO' &&
    /^[A-Za-z0-9_-]{43}$/u.test(message.capability ?? '')
  ) {
    const expectedUrl = `${sender.origin}/extension-wallet/v1/#extension=${chrome.runtime.id}&capability=${message.capability}`;
    const secretSenderValidated =
      sender.url === expectedUrl &&
      sender.frameId === 0 &&
      sender.documentLifecycle === 'active' &&
      typeof sender.tab?.id === 'number' &&
      typeof sender.documentId === 'string';
    if (!secretSenderValidated) {
      sendResponse(errorResponse());
      return false;
    }
    void capabilityDigest(message.capability).then(
      (resumeDigestHex) => {
        // Record only counts/booleans. Never retain the secret message or URL.
        observation = {
          ...observation,
          secretHelloCount: observation.secretHelloCount + 1,
          secretSenderValidated: true,
        };
        sendResponse({
          protocol: 'desk-trusted-wallet',
          version: 1,
          type: 'TRUSTED_SIGNER_FRAGMENT_REDEEMED',
          ok: true,
          capability: message.capability,
          resumeDigestHex,
          revision: 1,
        });
      },
      () => sendResponse(errorResponse()),
    );
    return true;
  }

  if (
    !exactKeys(message, ['protocol', 'version', 'type', 'resumeDigestHex']) ||
    message.protocol !== 'desk-trusted-wallet' ||
    message.version !== 1 ||
    message.type !== 'TRUSTED_SIGNER_RESUME' ||
    !/^[0-9a-f]{64}$/u.test(message.resumeDigestHex ?? '')
  ) {
    sendResponse(errorResponse());
    return false;
  }

  const senderData = senderRecord(sender);
  const expectedUrl = `${sender.origin}/extension-wallet/v1/resume/#extension=${chrome.runtime.id}&resume=${message.resumeDigestHex}`;
  if (sender.url !== expectedUrl || senderData.frameId !== 0) {
    sendResponse(errorResponse());
    return false;
  }
  const frameRequest =
    typeof sender.tab?.id === 'number' && sender.documentId
      ? chrome.webNavigation.getFrame({
          tabId: sender.tab.id,
          frameId: 0,
          documentId: sender.documentId,
        })
      : Promise.resolve(null);
  void frameRequest.then(
    (frame) => {
      observation = {
        ...observation,
        resumeCount: observation.resumeCount + 1,
        resumeSenderUrlValidated: true,
        sender: senderData,
        currentFrame:
          frame === null
            ? null
            : {
                url: frame.url,
                documentId: frame.documentId ?? null,
                documentLifecycle: frame.documentLifecycle ?? null,
              },
      };
      sendResponse(errorResponse());
    },
    () => sendResponse(errorResponse()),
  );
  return true;
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || message?.type !== 'GET_SENDER_OBSERVATION') return false;
  sendResponse(observation);
  return false;
});
