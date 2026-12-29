/**
 * A crew's workers asking people (`createCrew({ questions })`): each question
 * is an ask (`./asks.ts`, kind `worker`) in the stream its task came from,
 * written by the crew in the worker's words, and a person's reply to it is
 * the answer.
 *
 * Unlike an approval it is a message, not an event: it is something said to
 * the people there, so it goes out to their chats without a `deliver` of the
 * host's own. It mentions the worker, so neither it nor a reply to it waits
 * on the agents of that stream.
 *
 * Which answer counts is the crew's to settle, in the task's stream. What is
 * here only shows it: the ask's edit says how it ended.
 */

import {
  type Entry,
  type Inbox,
  InboxError,
  ref,
  type ViewEntry,
} from "@rien7/agent-inbox";
import {
  type AskPeople,
  CREW,
  type TaskAnswer,
  type TaskQuestion,
} from "@rien7/agent-run/crew";
import { type AskData, askBody, askOf, decisionOf, mayAnswer } from "./asks.ts";
import { postAs } from "./post.ts";

/** Entries read at once when looking for an ask, or for its answer. */
const PAGE = 100;

export function questionAsks(inbox: Inbox): AskPeople {
  /** Its id names it in its task; here, others' are asked too. */
  const nameOf = (q: TaskQuestion) => `${q.task}:${q.id}`;
  const keyOf = (q: TaskQuestion) => `question:${nameOf(q)}`;
  /** Whose question it is goes above it, and the worker's words are left as they are. */
  const bodyOf = (q: TaskQuestion, ask: AskData, line?: string) => {
    const body = askBody(ask, line);
    return q.heading ? { ...body, text: `${q.heading}\n${body.text}` } : body;
  };

  const askFor = (q: TaskQuestion): AskData => {
    const options = q.options.map((label, i) => ({
      id: String(i + 1),
      label,
    }));
    const best = options.find((o) => o.label === q.recommended);
    return {
      id: q.id,
      for: q.worker,
      kind: "worker",
      title: q.text,
      task: { ref: ref.stream(q.task), title: q.title },
      options,
      ...(best ? { recommended: best.id } : {}),
      ...(q.freeText ? { text: true } : {}),
      home: { stream: q.task },
    };
  };

  /** The entry of `q`'s ask: after what the stream had when it was asked. */
  async function find(q: TaskQuestion): Promise<ViewEntry | undefined> {
    for (let after = q.since; ; ) {
      const page = await inbox.history(q.origin, { after, limit: PAGE });
      const hit = page.find((e) => e.key === keyOf(q));
      const last = page.at(-1);
      if (hit || !last || page.length < PAGE) return hit;
      after = last.seq;
    }
  }

  /** What `reply` answers, if it is an answer to `ask` by someone who may give it. */
  async function answerIn(
    ask: ViewEntry,
    stream: string,
    reply: ViewEntry,
  ): Promise<TaskAnswer | null> {
    const st = await inbox.stream(stream);
    const data = askOf(ask);
    if (!st || !data) return null;
    // By this one reply: how the ask was shown to end since does not matter.
    const { done: _, answeredBy: __, ...open } = data;
    const d = decisionOf(
      { seq: ask.seq, data: { ask: open } },
      [reply],
      [...st.members],
    );
    // A file without a word is an answer in one's own way.
    const mute =
      data.text &&
      !reply.text.trim() &&
      !!reply.attachments?.length &&
      mayAnswer(open, reply.author, st.members);
    if (d.state !== "answered" && !mute) return null;
    const choice = d.state === "answered" ? d.choice : undefined;
    const { id, name } = reply.author;
    return {
      by: { id, ...(name === undefined ? {} : { name }) },
      text: data.options.find((o) => o.id === choice)?.label ?? reply.text,
      ...(reply.attachments?.length ? { attachments: reply.attachments } : {}),
      from: { stream, seq: reply.seq },
    };
  }

  return {
    async ask(q) {
      const st = await inbox.stream(q.origin);
      if (!st?.members.some((m) => m.kind === "person")) return false;
      try {
        await postAs(inbox, q.origin, CREW, bodyOf(q, askFor(q)), keyOf(q), {
          mentions: [q.worker],
        });
      } catch (e) {
        // Asked before, in other words: asked.
        if (!(e instanceof InboxError && e.code === "conflict")) throw e;
      }
      return true;
    },

    async answer(q) {
      const ask = await find(q);
      if (!ask) return null;
      for (let after = ask.seq; ; ) {
        const page = await inbox.history(q.origin, { after, limit: PAGE });
        for (const e of page) {
          const a =
            e.replyTo === ask.seq ? await answerIn(ask, q.origin, e) : null;
          if (a) return a;
        }
        const last = page.at(-1);
        if (!last || page.length < PAGE) return null;
        after = last.seq;
      }
    },

    async read(e: Entry) {
      if (e.replyTo === undefined || e.author.kind !== "person") return null;
      const [ask, reply] = await Promise.all(
        [e.replyTo, e.seq].map(
          async (seq) =>
            (await inbox.history(e.stream, { after: seq - 1, limit: 1 }))[0],
        ),
      );
      const data = ask && askOf(ask);
      if (
        !ask ||
        !reply ||
        data?.kind !== "worker" ||
        ask.author.id !== CREW.id
      )
        return null;
      const task = data.home?.stream;
      if (!task) return null;
      const answer = await answerIn(ask, e.stream, reply);
      return { task, question: data.id, ...(answer ? { answer } : {}) };
    },

    async close(q, { done, line, elsewhere }) {
      const ask = await find(q);
      if (!ask) return;
      const data: AskData = {
        ...askFor(q),
        done,
        ...(elsewhere === undefined ? {} : { answeredBy: elsewhere }),
      };
      try {
        await postAs(
          inbox,
          q.origin,
          CREW,
          bodyOf(q, data, line),
          `closed:${nameOf(q)}`,
          { kind: "edit", target: ask.seq },
        );
      } catch (e) {
        // It says how it ended already.
        if (!(e instanceof InboxError && e.code === "conflict")) throw e;
      }
    },

    async unshown(d) {
      // Never asked in that chat: nothing there is open.
      if (d.reason === "no_target") return null;
      const [e] = await inbox.history(d.stream, {
        after: d.seq - 1,
        limit: 1,
      });
      const ask = e && askOf(e);
      if (
        e?.kind !== "edit" ||
        e.author.id !== CREW.id ||
        ask?.kind !== "worker" ||
        !ask.home
      )
        return null;
      // Answered by a reply, it is over by what was said there.
      if (ask.done !== "closed" && ask.answeredBy === undefined) return null;
      const st = await inbox.stream(d.stream);
      const bound = st?.bindings.some(
        (b) => b.bridge === d.bridge && b.chat === d.chat,
      );
      return bound ? { task: ask.home.stream, question: ask.id } : null;
    },

    async say(q, line, how) {
      const to = "to" in how ? how.to : undefined;
      const seq = to?.seq ?? (await find(q))?.seq;
      if (seq === undefined) return;
      try {
        await inbox.append(
          q.origin,
          {
            author: CREW.id,
            body: { text: line },
            replyTo: seq,
            // For that person, or for nobody here: no agent is to answer it.
            mentions: [to?.author ?? q.worker],
            key: `${how.key}:${nameOf(q)}`,
          },
          { basis: null, ...("only" in how ? { deliver: [how.only] } : {}) },
        );
      } catch (e) {
        // Said before, in other words: said.
        if (!(e instanceof InboxError && e.code === "conflict")) throw e;
      }
    },
  };
}
