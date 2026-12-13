/**
 * Telling a person that a node is waiting on them.
 *
 * A node stops for a person in two ways: it escalates, or it parks at a gate.
 * Either is written to the ledger and the log, and until this existed nothing
 * left the machine: a pull request could wait for days unseen. A notice is one
 * message out, to a webhook, when either happens.
 *
 * It is a courtesy and not a guarantee. A notice is sent once, by the
 * controller that wrote the event, and a webhook that fails is logged and not
 * tried again: the ledger and `percheron status` stay the record of what is
 * waiting. Nothing is ever read back from the webhook.
 */

export const NOTICE_KINDS = ["escalated", "gate-parked"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

export interface Notice {
  kind: NoticeKind;
  engagement: string;
  node: string;
  /** The node's title, when the provider gave it one. */
  title?: string;
  /** The step the node stopped at. Absent for a node adopted already escalated. */
  step?: string;
  /** Why it stopped: the escalation's summary, or the gate's. */
  reason: string;
  /** The pull request a gate is waiting on, when there is one. */
  pullRequest?: string;
  /** Where the node's evidence is kept, as a path on the machine that ran it. */
  evidence?: string;
  /** What a person does next, when the controller knows. */
  next?: string;
  at: string;
}

export interface Notifier {
  /** Sends one notice. May throw: the controller logs it and carries on. */
  notify(notice: Notice): Promise<void>;
}

/** One line a person can act on from a phone. */
export function noticeText(n: Notice): string {
  const what = n.kind === "escalated" ? "escalated" : "is waiting at a gate";
  const lines = [
    `percheron: ${n.engagement}/${n.node} ${what}${n.step ? ` (${n.step})` : ""}`,
    n.reason,
  ];
  if (n.pullRequest) lines.push(n.pullRequest);
  if (n.next) lines.push(n.next);
  if (n.evidence) lines.push(`evidence: ${n.evidence}`);
  return lines.join("\n");
}

export type WebhookFormat = "json" | "slack";

/**
 * A notice as an HTTP POST. `json` sends the notice itself, with `text` beside
 * its fields. `slack` sends `{ "text": ... }`, the body a Slack incoming
 * webhook takes. The URL is a secret (whoever holds a Slack webhook URL can
 * post to the channel), so it is read from the environment and is never in a
 * spec, a log line or an error.
 */
export function webhookNotifier(opts: { urlEnv: string; format?: WebhookFormat; timeoutMs?: number; env?: Record<string, string | undefined> }): Notifier {
  const env = opts.env ?? process.env;
  return {
    async notify(notice) {
      const url = env[opts.urlEnv];
      if (!url) throw new Error(`${opts.urlEnv} is not set`);
      const text = noticeText(notice);
      const body = opts.format === "slack" ? { text } : { ...notice, text };
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(opts.timeoutMs ?? 5_000),
        });
      } catch (err) {
        // The cause of a failed fetch can carry the URL; only its kind is repeated.
        const name = (err as Error).name;
        throw new Error(name === "TimeoutError" || name === "AbortError" ? "the webhook did not answer in time" : "the webhook could not be reached");
      }
      if (!res.ok) throw new Error(`the webhook answered ${res.status}`);
    },
  };
}
