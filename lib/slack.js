'use strict';

// A small Slack Web API client over fetch: the one call the announce step and the approver
// ask make (a message to a channel, or a reply in a thread). The
// token is sent in a header and never put in a message or an error, so a failure quotes Slack's
// own short error code and nothing else.

class SlackError extends Error {
  constructor(message, { retryable = false, code, notPosted = false } = {}) {
    super(message);
    this.retryable = retryable;
    // Slack said it did not take the message (it refused it, or was rate limited): nothing is in the channel. An error
    // without it may have lost only the answer (a timeout, a dropped connection), so the message may be there.
    this.notPosted = notPosted;
    if (code) this.code = code;
  }
}

// What Slack answers when it has not taken the message and a second try can work.
const NOT_TAKEN = new Set(['ratelimited', 'service_unavailable']);

// The errors of a connection that never opened: no address for the host, a refusal, no route, a connect that timed out, or a
// certificate that was not trusted. No request reached Slack, so nothing was posted. A connection dropped once open (a reset, a
// timeout waiting for the answer) is not one of these: the message may have gone out.
const NEVER_CONNECTED = new Set([
  'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'ERR_TLS_CERT_ALTNAME_INVALID',
]);

// The code of a failed fetch: Node's fetch puts the socket's error, and its code, in `cause`.
function failureCode(e) {
  const code = (e && e.cause && e.cause.code) || (e && e.code);
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null;
}

function createSlackClient({
  token, apiUrl = 'https://slack.com/api', fetchImpl = globalThis.fetch, timeoutMs = 20000,
} = {}) {
  // One call: `body` is the request body and `type` its content type. A timeout or a dropped
  // connection is an error that is not retryable: a message may have gone out, and a second one
  // would be a second line in the channel.
  async function call(method, { body, type, posts }) {
    let res;
    try {
      res = await fetchImpl(`${apiUrl.replace(/\/+$/, '')}/${method}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': type, 'User-Agent': 'shipyard' },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      const code = failureCode(e);
      if (code && NEVER_CONNECTED.has(code)) throw new SlackError(`Slack could not be reached for ${method} (${code}): nothing was sent`, { code, notPosted: true });
      throw new SlackError(`Slack did not answer ${method} (${e && e.name === 'TimeoutError' ? 'timed out' : 'connection failed'})${posts ? '; the line may or may not have been posted' : ''}`);
    }
    if (res.status === 429) throw new SlackError(`Slack answered 429 to ${method} (rate limited)`, { retryable: posts, notPosted: true });
    if (!res.ok) throw new SlackError(`Slack answered ${res.status} to ${method}`, { retryable: posts && res.status === 503, notPosted: res.status === 503 });
    let answer;
    try {
      answer = await res.json();
    } catch {
      throw new SlackError(`Slack answered something that is not JSON to ${method}`);
    }
    if (!answer || answer.ok !== true) {
      // Slack's error is a short code such as `channel_not_found`; nothing else is echoed.
      const code = String((answer && answer.error) || 'unknown_error').replace(/[^a-z0-9_]/gi, '?').slice(0, 60);
      throw new SlackError(`Slack refused ${method === 'chat.postMessage' ? 'the message' : method}: ${code}`, { retryable: posts && NOT_TAKEN.has(code), code, notPosted: true });
    }
    return answer;
  }

  return {
    // Posts `text` to a channel (a name such as `#releases`, or an ID). With `blocks` (Block Kit),
    // Slack shows them and keeps `text` as the fallback for a notification. Links are not unfurled. With `threadTs`
    // (the `ts` an earlier post returned) the message is a reply in that message's thread, and `channel` is the ID it came back with.
    // Returns `{ channel, ts }`: the channel's ID.
    async postMessage(channel, text, { blocks, threadTs } = {}) {
      const answer = await call('chat.postMessage', {
        posts: true,
        type: 'application/json; charset=utf-8',
        body: JSON.stringify({
          channel, text, ...(blocks ? { blocks } : {}), ...(threadTs ? { thread_ts: threadTs } : {}), unfurl_links: false, unfurl_media: false, link_names: false,
        }),
      });
      return { channel: String(answer.channel || ''), ts: String(answer.ts || '') };
    },
  };
}

module.exports = { createSlackClient, SlackError };
