#include "concepts.hpp"
#include "profile.hpp"
#include "host_util.hpp"
#include <algorithm>
#include <array>
#include <map>
#include <memory>
#include <mutex>
#include <set>
#include <sstream>
#include <unordered_map>
#include <unordered_set>

namespace brain {
namespace {
using W = std::wstring;
constexpr size_t maxNotes = 12000, maxPhrasesPerNote = 96, maxExplicit = 72, maxConcepts = 1200,
                 maxVocabulary = 80000;
constexpr uintmax_t maxFile = 2 * 1024 * 1024, maxTotal = 256ull * 1024 * 1024;

W trim(W s) {
    auto first = s.find_first_not_of(L" \t\r\n");
    if (first == W::npos)
        return {};
    return s.substr(first, s.find_last_not_of(L" \t\r\n") - first + 1);
}
W lower(const W &s) {
    if (s.empty())
        return {};
    const auto n = static_cast<int>(s.size());
    int count = LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, s.data(), n, nullptr, 0, nullptr,
                              nullptr, 0);
    if (!count)
        return s;
    W result(count, 0);
    LCMapStringEx(LOCALE_NAME_INVARIANT, LCMAP_LOWERCASE, s.data(), n, result.data(), count, nullptr,
                  nullptr, 0);
    return result;
}
bool word(wchar_t c) {
    if (c < 128)
        return (c >= L'a' && c <= L'z') || (c >= L'A' && c <= L'Z') || (c >= L'0' && c <= L'9');
    WORD type = 0;
    return GetStringTypeW(CT_CTYPE1, &c, 1, &type) && (type & (C1_ALPHA | C1_DIGIT));
}
const std::unordered_set<W> &stopwords() {
    static auto words = [] {
        std::unordered_set<W> set;
        std::wistringstream input(
            L"a an the and as at are be but by can do does for from has have how if in into is it its "
            L"may more most of on one or our out should so some such than that their them then there "
            L"therefore these they this those through to use used using was we were what when where "
            L"which while will with within without would you your about after before also see note "
            L"notes section introduction overview summary references reference conclusion results "
            L"example examples new same only many each who very all both between under over not no yes "
            L"been being his her had he she said "
            L"o os as e da das de do dos com em um uma uns umas por para que se ao aos elas ele eles "
            L"eu este essa estas isto esta são sobre sem não sim ou como mais no na nos nas entre "
            L"le la les des du et en un une pour par qui que est sont dans au aux ce ces avec cette "
            L"ses sur ou pas plus nous vous elle il ils ne");
        for (W s; input >> s;)
            set.insert(s);
        return set;
    }();
    return words;
}
struct Mention {
    W label, key;
    std::string reason;
    size_t line{}, count{1}, lastLine{};
};
struct Doc {
    fs::path rel;
    std::vector<Mention> known, phrases;
};
struct Totals {
    size_t docs{}, hits{};
};
W cleanLabel(W value) {
    value = trim(std::move(value));
    while (!value.empty() && (value.front() == L'#' || value.front() == L'"' || value.front() == L'\''))
        value.erase(0, 1);
    while (!value.empty() && (value.back() == L'#' || value.back() == L'"' || value.back() == L'\''))
        value.pop_back();
    value = trim(std::move(value));
    if (value.size() > 128 || value.empty())
        return {};
    return value;
}
void explicitTerm(Doc &doc, W label, std::string reason, size_t line) {
    label = cleanLabel(std::move(label));
    auto key = lower(label);
    if (key.empty() || stopwords().count(key))
        return;
    for (auto &m : doc.known)
        if (m.key == key && m.reason == reason) {
            ++m.count;
            m.lastLine = line;
            return;
        }
    if (doc.known.size() < maxExplicit)
        doc.known.push_back({std::move(label), std::move(key), std::move(reason), line, 1, line});
}
void tags(Doc &d, const W &text, size_t line) {
    W token;
    for (wchar_t c : text) {
        if (word(c) || c == L'/' || c == L'-' || c == L'_')
            token.push_back(c);
        else if (!token.empty()) {
            explicitTerm(d, std::move(token), "tag", line);
            token.clear();
        }
    }
    if (!token.empty())
        explicitTerm(d, std::move(token), "tag", line);
}
void parseDocument(Doc &d, const W &source) {
    std::wistringstream lines(source);
    bool front = false, tagList = false;
    wchar_t fence = 0;
    size_t fenceLen = 0, lineNo = 0;
    std::map<W, Mention> counts;
    for (W line; std::getline(lines, line);) {
        ++lineNo;
        if (lineNo == 1 && !line.empty() && line[0] == 0xfeff)
            line.erase(0, 1);
        W clean = trim(line);
        if (lineNo == 1 && clean == L"---") {
            front = true;
            continue;
        }
        if (front) {
            if (clean == L"---" || clean == L"...") {
                front = false;
                continue;
            }
            if (lower(clean).starts_with(L"tags:")) {
                tagList = true;
                tags(d, clean.substr(5), lineNo);
            } else if (tagList && clean.starts_with(L"- "))
                tags(d, clean.substr(2), lineNo);
            else if (!clean.empty())
                tagList = false;
            continue;
        }
        if (clean.empty())
            continue;
        auto marker = clean.front();
        if (marker == L'`' || marker == L'~') {
            auto width = clean.find_first_not_of(marker);
            if (width == W::npos)
                width = clean.size();
            if (width >= 3 && (!fence || (fence == marker && width >= fenceLen &&
                                          trim(clean.substr(width)).empty()))) {
                if (fence) {
                    fence = 0;
                    fenceLen = 0;
                } else {
                    fence = marker;
                    fenceLen = width;
                }
                continue;
            }
        }
        if (fence || line.starts_with(L"    ") || line.starts_with(L"\t"))
            continue;
        // Clear inline code, preserving character positions for later scans.
        for (size_t i = 0; i < line.size();) {
            auto a = line.find(L'`', i);
            if (a == W::npos)
                break;
            auto e = line.find_first_not_of(L'`', a);
            if (e == W::npos)
                e = line.size();
            auto b = line.find(W(e - a, L'`'), e);
            if (b == W::npos) {
                std::fill(line.begin() + a, line.end(), L' ');
                break;
            }
            auto end = b + e - a;
            std::fill(line.begin() + a, line.begin() + end, L' ');
            i = end;
        }
        clean = trim(line);
        size_t level = clean.find_first_not_of(L'#');
        if (level >= 1 && level <= 6 && level < clean.size() &&
            (clean[level] == L' ' || clean[level] == L'\t'))
            explicitTerm(d, clean.substr(level + 1), "heading", lineNo);
        for (size_t i = 0; i < line.size();) {
            auto a = line.find(L"[[", i);
            if (a == W::npos)
                break;
            auto b = line.find(L"]]", a + 2);
            if (b == W::npos)
                break;
            auto target = line.substr(a + 2, b - a - 2);
            target = target.substr(0, target.find_first_of(L"|#"));
            auto slash = target.find_last_of(L"/\\");
            if (slash != W::npos)
                target.erase(0, slash + 1);
            if (lower(target).ends_with(L".md"))
                target.resize(target.size() - 3);
            explicitTerm(d, target, "wiki mention", lineNo);
            std::fill(line.begin() + a, line.begin() + b + 2, L' ');
            i = b + 2;
        }
        for (size_t i = 0; i < line.size(); ++i)
            if (line[i] == L'#' && (i == 0 || !word(line[i - 1]))) {
                size_t end = i + 1;
                while (end < line.size() &&
                       (word(line[end]) || line[end] == L'/' || line[end] == L'-' || line[end] == L'_'))
                    ++end;
                if (end > i + 1) {
                    explicitTerm(d, line.substr(i + 1, end - i - 1), "tag", lineNo);
                    std::fill(line.begin() + i, line.begin() + end, L' ');
                    i = end - 1;
                }
            }
        auto text = lower(line);
        W prior;
        for (size_t i = 0; i < text.size();) {
            if (!word(text[i])) {
                if (text[i] != L' ' && text[i] != L'\t' && text[i] != L'-')
                    prior.clear();
                ++i;
                continue;
            }
            size_t b = i;
            while (i < text.size() && word(text[i]))
                ++i;
            auto token = text.substr(b, i - b);
            if (token.size() < 3 || token.size() > 40 || stopwords().count(token) ||
                (token[0] >= L'0' && token[0] <= L'9')) {
                prior.clear();
                continue;
            }
            if (!prior.empty()) {
                W key = prior + L" " + token;
                auto it = counts.find(key);
                if (it != counts.end()) {
                    ++it->second.count;
                    it->second.lastLine = lineNo;
                } else if (counts.size() < 1024)
                    counts.emplace(key, Mention{key, key, "shared phrase", lineNo, 1, lineNo});
            }
            prior = std::move(token);
        }
    }
    for (auto &[key, m] : counts)
        d.phrases.push_back(std::move(m));
    std::sort(d.phrases.begin(), d.phrases.end(), [](auto &a, auto &b) {
        if (a.count != b.count)
            return a.count > b.count;
        if (a.line != b.line)
            return a.line < b.line;
        return a.key < b.key;
    });
    if (d.phrases.size() > maxPhrasesPerNote)
        d.phrases.resize(maxPhrasesPerNote);
}
bool ignored(const fs::path &dir) {
    const auto name = lower(dir.filename().wstring());
    static const std::set<W> skip = {L"node_modules", L"graphify-out", L"vendor", L"third_party",
                                     L"build",        L"dist",         L"target", L"__pycache__"};
    return name.empty() || name.front() == L'.' || skip.count(name);
}
struct Locks {
    std::vector<HANDLE> values;
    ~Locks() {
        for (auto h : values)
            CloseHandle(h);
    }
    void pin(const fs::path &p, bool dir) {
        HANDLE h =
            CreateFileW(p.c_str(), FILE_READ_ATTRIBUTES, FILE_SHARE_READ | (dir ? FILE_SHARE_WRITE : 0),
                        nullptr, OPEN_EXISTING,
                        FILE_FLAG_OPEN_REPARSE_POINT | (dir ? FILE_FLAG_BACKUP_SEMANTICS : 0), nullptr);
        if (h == INVALID_HANDLE_VALUE)
            throw std::runtime_error("A concept graph input is unavailable or changing.");
        BY_HANDLE_FILE_INFORMATION info{};
        if (!GetFileInformationByHandle(h, &info) ||
            storage::onHandle(h,info.dwFileAttributes)!=storage::Availability::local ||
            bool(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != dir) {
            CloseHandle(h);
            throw std::runtime_error("The concept builder requires ordinary vault files and folders.");
        }
        values.push_back(h);
    }
};
std::string lineAt(size_t n) {
    return "line " + std::to_string(n);
}
std::string conceptId(const W &key) {
    return "concept:" + utf8(key);
}
json assemble(const std::vector<Doc> &docs, const std::unordered_map<W, Totals> &counts) {
    std::vector<W> inferred;
    for (const auto &[key, stats] : counts)
        if (stats.docs >= 2)
            inferred.push_back(key);
    std::sort(inferred.begin(), inferred.end(), [&](const W &a, const W &b) {
        auto x = counts.at(a), y = counts.at(b);
        if (x.docs != y.docs)
            return x.docs > y.docs;
        if (x.hits != y.hits)
            return x.hits > y.hits;
        return a < b;
    });
    if (inferred.size() > maxConcepts)
        inferred.resize(maxConcepts);
    std::unordered_set<W> selected(inferred.begin(), inferred.end());
    json nodes = json::array(), links = json::array();
    std::set<W> added;
    const size_t perNote = std::min<size_t>(96, 180000 / std::max<size_t>(1, docs.size()));
    for (const auto &doc : docs) {
        const auto path = utf8(doc.rel.generic_wstring()), note = "note:" + path;
        nodes.push_back({{"id", note},
                         {"label", utf8(doc.rel.stem().wstring())},
                         {"source_file", path},
                         {"node_kind", "note"}});
        std::vector<const Mention *> members;
        std::set<W> distinct;
        auto add = [&](const Mention &m, bool infer) {
            const auto id = conceptId(m.key);
            if (added.insert(m.key).second) {
                json n = {{"id", id},
                          {"label", utf8(m.label)},
                          {"node_kind", "concept"},
                          {"source_file", path},
                          {"source_location", lineAt(m.line)}};
                if (selected.count(m.key))
                    n["document_frequency"] = counts.at(m.key).docs;
                nodes.push_back(std::move(n));
            }
            links.push_back({{"source", note},
                             {"target", id},
                             {"relation", m.reason},
                             {"confidence", infer ? "INFERRED" : "EXTRACTED"},
                             {"source_file", path},
                             {"source_location", lineAt(m.line)},
                             {"occurrences", m.count},
                             {"factual_validation", false}});
            if (distinct.insert(m.key).second && members.size() < 6)
                members.push_back(&m);
        };
        std::vector<const Mention *> termMatches;
        for (const auto &m : doc.phrases)
            if (selected.count(m.key))
                termMatches.push_back(&m);
        const size_t start = links.size(), reserved = std::min(termMatches.size(), perNote / 3);
        const size_t directBudget = perNote - std::min<size_t>(15, perNote / 4);
        for (const auto &m : doc.known) {
            if (links.size() - start >= directBudget - reserved)
                break;
            add(m, false);
        }
        for (const auto *m : termMatches) {
            if (links.size() - start >= directBudget)
                break;
            add(*m, true);
        }
        for (size_t i = 0; i < members.size(); ++i)
            for (size_t j = i + 1; j < members.size() && links.size() - start < perNote; ++j)
                links.push_back({{"source", conceptId(members[i]->key)},
                                 {"target", conceptId(members[j]->key)},
                                 {"relation", "co-occurs in note"},
                                 {"confidence", "INFERRED"},
                                 {"source_file", path},
                                 {"source_location", "lines " + std::to_string(members[i]->line) +
                                                         ", " + std::to_string(members[j]->line)},
                                 {"navigation_only", true},
                                 {"factual_validation", false}});
    }
    return {{"directed", true},
            {"multigraph", true},
            {"graph",
             {{"producer", "IA Brain concept extraction"},
              {"method", "Markdown structure and recurring adjacent terms"},
              {"inferred_concepts", inferred.size()},
              {"max_relations_per_note", perNote}}},
            {"nodes", std::move(nodes)},
            {"links", std::move(links)}};
}
} // namespace
std::string build_concept_graph(const fs::path &folder, const std::string &payload) {
    if (!json::parse(payload.empty() ? "{}" : payload).is_object())
        throw std::runtime_error("Concept graph settings must be an object.");
    static std::mutex buildMutex;
    std::lock_guard guard(buildMutex);
    auto root = fs::canonical(storage::localFolder(folder));
    if(curated_vault(root)) throw std::runtime_error("Use the curated Atlas and retrieval indexes for this vault. Generic Markdown graph extraction is disabled here.");
    Locks rootLock;
    rootLock.pin(root, true);
    std::vector<fs::path> files;
    for (auto it =
             fs::recursive_directory_iterator(root, fs::directory_options::skip_permission_denied);
         it != fs::recursive_directory_iterator(); ++it) {
        auto path = it->path();
        if (reparse(path) || (it->is_directory() && ignored(path))) {
            it.disable_recursion_pending();
            continue;
        }
        if (it->is_regular_file() && !path.filename().wstring().starts_with(L".") &&
            lower(path.extension().wstring()) == L".md")
            files.push_back(path.lexically_relative(root));
    }
    std::sort(files.begin(), files.end());
    std::vector<Doc> docs;
    std::unordered_map<W, Totals> counts;
    uintmax_t bytes = 0;
    size_t skipped = 0;
    for (const auto &rel : files) {
        if (docs.size() >= maxNotes) {
            ++skipped;
            continue;
        }
        try {
            Locks pins;
            fs::path dir = root;
            for (const auto &part : rel.parent_path()) {
                dir /= part;
                pins.pin(dir, true);
            }
            pins.pin(root / rel, false);
            auto length = fs::file_size(root / rel);
            if (length > maxFile || bytes + length > maxTotal) {
                ++skipped;
                continue;
            }
            auto body = wide(read_small(root / rel, maxFile));
            Doc doc;
            doc.rel = rel;
            parseDocument(doc, body);
            for (const auto &m : doc.phrases) {
                if (counts.size() >= maxVocabulary && !counts.count(m.key))
                    continue;
                auto &state = counts[m.key];
                ++state.docs;
                state.hits += m.count;
            }
            bytes += length;
            docs.push_back(std::move(doc));
        } catch (const std::runtime_error &) {
            ++skipped;
        }
    }
    if (docs.empty())
        throw std::runtime_error("No readable Markdown notes were found for concept extraction.");
    auto graph = assemble(docs, counts);
    fs::path dir = root;
    Locks out;
    for (const auto part : {L".ia-brain", L"concepts", L"graphify-out"}) {
        dir /= part;
        fs::create_directory(dir);
        out.pin(dir, true);
    }
    auto output = dir / L"graph.json";
    if (reparse(output))
        throw std::runtime_error("The concept graph destination is a link.");
    graph["graph"]["skipped_notes"] = skipped;
    publish_bytes(output, graph.dump());
    return json{{"source", "concepts"},
                {"engine", "native concepts"},
                {"files", docs.size()},
                {"skipped", skipped},
                {"nodes", graph["nodes"].size()},
                {"edges", graph["links"].size()},
                {"inferred", graph["graph"]["inferred_concepts"]},
                {"path", ".ia-brain/concepts/graphify-out/graph.json"}}
        .dump();
}
} // namespace brain
