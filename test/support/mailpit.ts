import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';

/** Pinned like the other test images. The superproject's compose file runs `axllent/mailpit:v1`. */
export const MAILPIT_IMAGE = 'axllent/mailpit:v1.34.1';

export interface MailpitAddress {
  readonly Name: string;
  readonly Address: string;
}

export interface MailpitMessage {
  readonly ID: string;
  readonly From: MailpitAddress;
  readonly To: readonly MailpitAddress[];
  readonly Subject: string;
  readonly Text: string;
  readonly HTML: string;
  readonly Attachments: readonly { ContentType: string; FileName: string }[];
  readonly Inline: readonly { ContentType: string; ContentID: string; FileName: string }[];
}

export interface Mailpit {
  readonly host: string;
  readonly smtpPort: number;
  /** Every message sent to `address`, newest first. */
  readonly messagesTo: (address: string) => Promise<MailpitMessage[]>;
  /** Waits until a message to `address` arrives and returns the newest one. */
  readonly waitForMessage: (address: string, timeoutMs?: number) => Promise<MailpitMessage>;
  readonly stop: () => Promise<void>;
}

interface MailpitSearch {
  readonly messages: readonly { readonly ID: string }[];
}

/** Starts Mailpit (SMTP and its HTTP API) in a container, for tests that deliver email. */
export async function startMailpit(): Promise<Mailpit> {
  const container: StartedTestContainer = await new GenericContainer(MAILPIT_IMAGE)
    .withExposedPorts(1025, 8025)
    .withEnvironment({ MP_SMTP_AUTH_ACCEPT_ANY: '1', MP_SMTP_AUTH_ALLOW_INSECURE: '1' })
    .withWaitStrategy(Wait.forHttp('/readyz', 8025))
    .start();
  const host = container.getHost();
  const api = `http://${host}:${container.getMappedPort(8025)}/api/v1`;

  const getJson = async <T>(path: string): Promise<T> => {
    const response = await fetch(`${api}${path}`);
    if (!response.ok) {
      throw new Error(`Mailpit ${path} answered ${response.status}`);
    }
    return (await response.json()) as T;
  };

  const messagesTo = async (address: string): Promise<MailpitMessage[]> => {
    const search = await getJson<MailpitSearch>(
      `/search?query=${encodeURIComponent(`to:"${address}"`)}`,
    );
    const messages = await Promise.all(
      search.messages.map((item) => getJson<MailpitMessage>(`/message/${item.ID}`)),
    );
    // SMTP uses CRLF line endings; tests compare with LF.
    return messages.map((message) => ({ ...message, Text: message.Text.replace(/\r\n/g, '\n') }));
  };

  return {
    host,
    smtpPort: container.getMappedPort(1025),
    messagesTo,
    waitForMessage: async (address, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const [newest] = await messagesTo(address);
        if (newest !== undefined) {
          return newest;
        }
        if (Date.now() > deadline) {
          throw new Error(`No email to ${address} within ${timeoutMs} ms`);
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    },
    stop: async () => {
      await container.stop();
    },
  };
}
