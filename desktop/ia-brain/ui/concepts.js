(() => {
  "use strict";
  const stop = new Set(
      ("a an the and as at are be but by can do does for from has have how if in into is it its may more most of on one or our out should so some such than that their them then there therefore these they this those through to use used using was we were what when where which while will with within without would you your about after before also see note notes section introduction overview summary references reference conclusion results example examples new same only many each who very all both between under over not no yes been being his her had he she said " +
       "o os as e da das de do dos com em um uma uns umas por para que se ao aos elas ele eles eu este essa estas isto esta são sobre sem não sim ou como mais no na nos nas entre " +
       "le la les des du et en un une pour par qui que est sont dans au aux ce ces avec cette ses sur ou pas plus nous vous elle il ils ne")
          .split(/\s+/));
  const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const normalize = s => s.toLowerCase();
  const id = s => "concept:" + s;
  const ignored = new Set([
    "node_modules", "graphify-out", "vendor", "third_party", "build", "dist", "target",
    "__pycache__"
  ]);
  function extract(path, body) {
    const explicit = new Map(), phrases = new Map();
    let fence = null, front = false, tagList = false;
    const put = (label, reason, line) => {
      label = label.trim().replace(/^[#'"]+|[#'"]+$/g, "").trim();
      const key = normalize(label), identity = key + "\0" + reason;
      if (!key || key.length > 128 || stop.has(key))
        return;
      if (explicit.has(identity))
        explicit.get(identity).count++;
      else if (explicit.size < 72)
        explicit.set(identity, {label, key, reason, line, count: 1});
    };
    const parseTags = (str, line) => {
      for (const match of str.matchAll(/[\p{L}\p{N}_\/-]+/gu))
        put(match[0], "tag", line);
    };
    for (const [index, raw] of body.replace(/^\uFEFF/, "").split(/\r?\n/).entries()) {
      const lineNo = index + 1, trimmed = raw.trim();
      if (index === 0 && trimmed === "---") {
        front = true;
        continue;
      }
      if (front) {
        if (trimmed === "---" || trimmed === "...") {
          front = false;
          continue;
        }
        if (/^tags:/i.test(trimmed)) {
          tagList = true;
          parseTags(trimmed.slice(5), lineNo);
        } else if (tagList && trimmed.startsWith("- "))
          parseTags(trimmed.slice(2), lineNo);
        else if (trimmed)
          tagList = false;
        continue;
      }
      const codeFence = trimmed.match(/^(`{3,}|~{3,})/);
      if (codeFence &&
          (!fence ||
           (codeFence[1][0] === fence[0] && codeFence[1].length >= fence.length &&
            !trimmed.slice(codeFence[1].length).trim()))) {
        fence = fence ? null : codeFence[1];
        continue;
      }
      if (fence || /^( {4}|\t)/.test(raw))
        continue;
      let text = raw.replace(/(`+)[\s\S]*?\1/g, " ").replace(/`.*$/, " ");
      const head = text.trim().match(/^#{1,6}[ \t]+(.+)/);
      if (head)
        put(head[1], "heading", lineNo);
      text = text.replace(/\[\[([^\]]{1,500})\]\]/g, (match, body) => {
        const target = body.split(/[|#]/)[0].split(/[\\/]/).pop().replace(/\.md$/i, "");
        put(target, "wiki mention", lineNo);
        return " ";
      });
      text = text.replace(/(^|[^\p{L}\p{N}_])#([\p{L}\p{N}_\/-]+)/gu, (match, before, tag) => {
        put(tag, "tag", lineNo);
        return before + " ";
      });
      let prior = "", end = 0;
      for (const match of normalize(text).matchAll(/[\p{L}\p{N}]+/gu)) {
        if (/[^ \t-]/.test(text.slice(end, match.index)))
          prior = "";
        end = match.index + match[0].length;
        const token = match[0];
        if (token.length < 3 || token.length > 40 || stop.has(token) || /^\d/.test(token)) {
          prior = "";
          continue;
        }
        if (prior) {
          const key = prior + " " + token;
          if (phrases.has(key))
            phrases.get(key).count++;
          else if (phrases.size < 1024)
            phrases.set(key, {key, label: key, reason: "shared phrase", line: lineNo, count: 1});
        }
        prior = token;
      }
    }
    return {
      path,
      explicit: [...explicit.values()],
      phrases: [...phrases.values()]
                   .sort((a, b) => b.count - a.count || a.line - b.line || cmp(a.key, b.key))
                   .slice(0, 96)
    };
  }
  async function build(io) {
    if (typeof io.writeConceptGraph !== "function")
      throw Error("The vault does not provide a concept graph destination.");
    const docs = [], counts = new Map();
    const paths =
        [...new Set((await io.listFiles()).map(f => typeof f === "string" ? f : f.path))]
            .filter(f => {
              if (!f || !f.toLowerCase().endsWith(".md") || f.includes(":") || /^[\\/]/.test(f))
                return false;
              return f.split(/[\\/]/).every(
                  part => part && !part.startsWith(".") && !ignored.has(part.toLowerCase()));
            })
            .sort(cmp);
    const fileLimit = 2 * 1024 * 1024, totalLimit = 256 * 1024 * 1024;
    let bytes = 0, skipped = 0;
    for (const path of paths) {
      if (docs.length >= 12000) {
        skipped++;
        continue;
      }
      let body, doc, size;
      try {
        const stamp = await io.stamp(path);
        size = typeof stamp === "string" ? Number(stamp.split(":")[0]) : Number(stamp?.size);
        if (Number.isFinite(size) && (size > fileLimit || bytes + size > totalLimit)) {
          skipped++;
          continue;
        }
        body = await io.readText(path);
        if (typeof body !== "string")
          throw Error("Could not read text.");
        if (!Number.isFinite(size))
          size = new TextEncoder().encode(body).length;
        if (size > fileLimit || bytes + size > totalLimit) {
          skipped++;
          continue;
        }
        doc = extract(path, body);
      } catch {
        skipped++;
        continue;
      }
      for (const term of doc.phrases) {
        if (!counts.has(term.key) && counts.size >= 80000)
          continue;
        const info = counts.get(term.key) || {docs: 0, hits: 0};
        info.docs++;
        info.hits += term.count;
        counts.set(term.key, info);
      }
      bytes += size;
      docs.push(doc);
    }
    if (!docs.length)
      throw Error("No readable Markdown notes were found for concept extraction.");
    const selected = new Set(
        [...counts]
            .filter(([, v]) => v.docs >= 2)
            .sort((a, b) => b[1].docs - a[1].docs || b[1].hits - a[1].hits || cmp(a[0], b[0]))
            .slice(0, 1200)
            .map(e => e[0]));
    const nodes = [], links = [], added = new Set(),
          edgeBudget = Math.min(96, Math.floor(180000 / docs.length));
    for (const doc of docs) {
      const note = "note:" + doc.path, start = links.length;
      nodes.push({
        id: note,
        label: doc.path.split(/[\\/]/).pop().replace(/\.md$/i, ""),
        source_file: doc.path,
        node_kind: "note"
      });
      const members = [], distinct = new Set();
      const add = (term, infer) => {
        const location = "line " + term.line, concept = id(term.key);
        if (!added.has(term.key)) {
          added.add(term.key);
          const node = {
            id: concept,
            label: term.label,
            node_kind: "concept",
            source_file: doc.path,
            source_location: location
          };
          if (selected.has(term.key))
            node.document_frequency = counts.get(term.key).docs;
          nodes.push(node);
        }
        links.push({
          source: note,
          target: concept,
          relation: term.reason,
          confidence: infer ? "INFERRED" : "EXTRACTED",
          source_file: doc.path,
          source_location: location,
          occurrences: term.count,
          factual_validation: false
        });
        if (!distinct.has(term.key) && members.length < 6)
          members.push(term);
        distinct.add(term.key);
      };
      const terms = doc.phrases.filter(m => selected.has(m.key)),
            reserved = Math.min(terms.length, Math.floor(edgeBudget / 3));
      const directBudget = edgeBudget - Math.min(15, Math.floor(edgeBudget / 4));
      for (const term of doc.explicit) {
        if (links.length - start >= directBudget - reserved)
          break;
        add(term, false);
      }
      for (const term of terms) {
        if (links.length - start >= directBudget)
          break;
        add(term, true);
      }
      for (let i = 0; i < members.length; i++)
        for (let j = i + 1; j < members.length && links.length - start < edgeBudget; j++)
          links.push({
            source: id(members[i].key),
            target: id(members[j].key),
            relation: "co-occurs in note",
            confidence: "INFERRED",
            source_file: doc.path,
            source_location: "lines " + members[i].line + ", " + members[j].line,
            navigation_only: true,
            factual_validation: false
          });
    }
    const graph = {
      directed: true,
      multigraph: true,
      graph: {
        producer: "IA Brain concept extraction",
        method: "Markdown structure and recurring adjacent terms",
        inferred_concepts: selected.size,
        skipped_notes: skipped,
        max_relations_per_note: edgeBudget
      },
      nodes,
      links
    };
    await io.writeConceptGraph(JSON.stringify(graph));
    return {
      source: "concepts",
      engine: "browser concepts",
      files: docs.length,
      skipped,
      nodes: nodes.length,
      edges: links.length,
      inferred: selected.size,
      path: ".ia-brain/concepts/graphify-out/graph.json"
    };
  }
  window.BrainConcepts = {build};
})();
