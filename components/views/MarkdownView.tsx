"use client";

import { createElement, type ReactNode } from "react";

type Props = {
  body: string;
  linkTargets: Map<string, string>;
  onOpenNote: (path: string) => void;
  onTag?: (tag: string) => void;
};

type InlineOpts = Pick<Props, "linkTargets" | "onOpenNote" | "onTag">;

const INLINE_SOURCE =
  /\[\[([^[\]]+?)\]\]|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)|(https?:\/\/[^\s<>()]+)|\*\*([^*]+)\*\*|__([^_]+)__|\*([^*\n]+)\*|(^|[\s(,;])#([\p{L}_][\p{L}\p{N}_/-]*)/gu;

function pushText(out: ReactNode[], text: string, key: string) {
  if (text) out.push(<span key={key}>{text}</span>);
}

function renderInline(text: string, opts: InlineOpts, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const codeRe = /`([^`]+)`/g;
  let last = 0;
  let codeIdx = 0;
  let cm: RegExpExecArray | null;
  while ((cm = codeRe.exec(text)) !== null) {
    if (cm.index > last) {
      nodes.push(...renderRich(text.slice(last, cm.index), opts, `${keyPrefix}-r${codeIdx}`));
    }
    nodes.push(
      <code key={`${keyPrefix}-code${codeIdx}`} className="mdcode">
        {cm[1]}
      </code>,
    );
    last = cm.index + cm[0].length;
    codeIdx++;
  }
  if (last < text.length) {
    nodes.push(...renderRich(text.slice(last), opts, `${keyPrefix}-r${codeIdx}`));
  }
  return nodes;
}

function renderRich(text: string, opts: InlineOpts, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  const re = new RegExp(INLINE_SOURCE.source, INLINE_SOURCE.flags);
  let last = 0;
  let idx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const key = `${keyPrefix}-${idx++}`;
    if (m[9] !== undefined) {
      // Tag branch consumed its leading prefix character; keep it as prose.
      const prefix = m[8] ?? "";
      const tagStart = m.index + prefix.length;
      if (tagStart > last) pushText(nodes, text.slice(last, tagStart), `${key}-t`);
      const tag = m[9].toLowerCase();
      if (opts.onTag) {
        const onTag = opts.onTag;
        nodes.push(
          <button
            key={key}
            type="button"
            className="mdtag"
            onClick={(e) => {
              e.stopPropagation();
              onTag(tag);
            }}
          >
            #{tag}
          </button>,
        );
      } else {
        nodes.push(
          <span key={key} className="mdtag static">
            #{tag}
          </span>,
        );
      }
      last = re.lastIndex;
      continue;
    }
    if (m.index > last) pushText(nodes, text.slice(last, m.index), `${key}-t`);
    if (m[1] !== undefined) {
      const raw = m[1];
      const pipe = raw.indexOf("|");
      const beforeAlias = pipe >= 0 ? raw.slice(0, pipe) : raw;
      const alias = pipe >= 0 ? raw.slice(pipe + 1).trim() : "";
      const target = beforeAlias.split("#")[0].trim();
      const label = alias || target || raw;
      const href = target ? opts.linkTargets.get(target.toLowerCase()) : undefined;
      if (href) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="mdwikilink"
            title={`Open note: ${target}`}
            onClick={(e) => {
              e.stopPropagation();
              opts.onOpenNote(href);
            }}
          >
            {label}
          </button>,
        );
      } else {
        nodes.push(
          <span key={key} className="mdwikilink unresolved" title="Unresolved wikilink">
            [[{label}]]
          </span>,
        );
      }
    } else if (m[2] !== undefined && m[3] !== undefined) {
      nodes.push(
        <a key={key} href={m[3]} target="_blank" rel="noreferrer noopener" className="mdurl">
          {m[2]}
        </a>,
      );
    } else if (m[4] !== undefined) {
      const raw = m[4];
      const trail = /[.,;:!?]+$/.exec(raw)?.[0] ?? "";
      const url = trail ? raw.slice(0, raw.length - trail.length) : raw;
      nodes.push(
        <a key={key} href={url} target="_blank" rel="noreferrer noopener" className="mdurl">
          {url}
        </a>,
      );
      if (trail) nodes.push(<span key={`${key}-trail`}>{trail}</span>);
    } else if (m[5] !== undefined || m[6] !== undefined) {
      const inner = m[5] ?? m[6] ?? "";
      nodes.push(<strong key={key}>{renderInline(inner, opts, `${key}-strong`)}</strong>);
    } else if (m[7] !== undefined) {
      nodes.push(<em key={key}>{renderInline(m[7], opts, `${key}-em`)}</em>);
    }
    last = re.lastIndex;
  }
  if (last < text.length) pushText(nodes, text.slice(last), `${keyPrefix}-tail`);
  return nodes;
}

function isListLine(line: string): boolean {
  return /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
}

function isOrderedLine(line: string): boolean {
  return /^\s*\d+[.)]\s+/.test(line);
}

function isBlockStart(line: string): boolean {
  return (
    isListLine(line) ||
    /^#{1,6}\s+/.test(line) ||
    /^\s*(?:```|~~~)/.test(line) ||
    /^\s*>\s?/.test(line) ||
    /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)
  );
}

export default function MarkdownView({ body, linkTargets, onOpenNote, onTag }: Props) {
  const opts: InlineOpts = { linkTargets, onOpenNote, onTag };
  const normalized = (body ?? "").replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const blocks: ReactNode[] = [];
  let i = 0;
  let b = 0;

  while (i < lines.length) {
    const raw = lines[i];
    if (!raw.trim()) {
      i++;
      continue;
    }

    const fence = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
    if (fence) {
      const marker = fence[1][0];
      const lang = fence[2].trim();
      const closeRe = new RegExp(`^\\s*${marker === "`" ? "`" : "~"}{3,}`);
      i++;
      const code: string[] = [];
      while (i < lines.length && !closeRe.test(lines[i])) {
        code.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push(
        <pre key={`b${b++}`} className="mdpre" data-lang={lang || undefined}>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw);
    if (heading) {
      const level = heading[1].length;
      const text = heading[2];
      blocks.push(
        createElement(
          `h${level}`,
          { key: `b${b++}`, className: `mdh mdh${level}` },
          ...renderInline(text, opts, `h${b}`),
        ),
      );
      i++;
      continue;
    }

    if (/^\s*>\s?/.test(raw)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push(
        <blockquote key={`b${b++}`} className="mdquote">
          {quoteLines.map((ql, qi) => {
            if (!ql.trim()) return null;
            return <p key={qi}>{renderInline(ql, opts, `q${b}-${qi}`)}</p>;
          })}
        </blockquote>,
      );
      continue;
    }

    if (isListLine(raw)) {
      const ordered = isOrderedLine(raw);
      const items: string[] = [];
      while (i < lines.length && isListLine(lines[i]) && isOrderedLine(lines[i]) === ordered) {
        items.push(lines[i].replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""));
        i++;
      }
      const listKey = `b${b++}`;
      blocks.push(
        createElement(
          ordered ? "ol" : "ul",
          { key: listKey, className: "mdlist" },
          ...items.map((item, ii) => (
            <li key={ii}>{renderInline(item, opts, `${listKey}-${ii}`)}</li>
          )),
        ),
      );
      continue;
    }

    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(raw)) {
      blocks.push(<hr key={`b${b++}`} className="mdhr" />);
      i++;
      continue;
    }

    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) {
      para.push(lines[i].trim());
      i++;
    }
    if (para.length === 0) {
      para.push(raw.trim());
      i++;
    }
    const pKey = `b${b++}`;
    blocks.push(
      <p key={pKey} className="mdp">
        {renderInline(para.join(" "), opts, pKey)}
      </p>,
    );
  }

  return (
    <div className="mdbody">
      {blocks.length ? blocks : <p className="mdp faint">This note has no body yet.</p>}
    </div>
  );
}
