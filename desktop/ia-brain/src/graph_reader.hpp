#pragma once
#include "json.hpp"
#include <functional>
#include <stdexcept>
#include <string>
#include <unordered_set>
#include <vector>

namespace brain::graph_io {
using Json = nlohmann::json;
// Stream complete input but retain only fields needed for navigation. This avoids
// materializing nested audit histories and large Graphify properties in memory.
enum class Scope { Ignore, Root, Records, Assignments, Row };
struct Frame {
    Scope scope;
    std::string section, key, assignment;
    Json row;
};
template<bool IncludeArchivedGroups>
class RecordReader : public nlohmann::json_sax<Json> {
    using Consumer = std::function<void(const std::string &, const std::string &, const Json &)>;
    Consumer consume;
    std::vector<Frame> stack;
    bool atlas;
    bool isSection(const std::string &key) const {
        if (atlas)
            return key == "areas" || key == "groups" || key == "bridges" || key == "level_bridges" ||
                   (IncludeArchivedGroups && key == "archived_groups");
        return key == "nodes" || key == "links" || key == "edges";
    }
    bool scalar(Json v) {
        if (stack.empty())
            throw std::runtime_error("The graph must contain a JSON object.");
        auto &f = stack.back();
        if (f.scope == Scope::Root && (f.key == "directed" || f.key == "multigraph") && v.is_boolean())
            flags[f.key] = v;
        if (f.scope != Scope::Row)
            return true;
        static const std::unordered_set<std::string> keys = {"id",
                                                             "label",
                                                             "name",
                                                             "path",
                                                             "source_file",
                                                             "source_location",
                                                             "node_kind",
                                                             "kind",
                                                             "file_type",
                                                             "community",
                                                             "community_name",
                                                             "description",
                                                             "source",
                                                             "target",
                                                             "relation",
                                                             "relation_type",
                                                             "confidence",
                                                             "confidence_score",
                                                             "weight",
                                                             "navigation_only",
                                                             "factual_validation",
                                                             "record_id",
                                                             "role", "parent",
                                                             "area",
                                                             "leaf",
                                                             "micro",
                                                             "sub",
                                                             "a",
                                                             "b"};
        if (keys.count(f.key))
            f.row[f.key] = std::move(v);
        return true;
    }
    bool start(bool object) {
        Frame f{Scope::Ignore, {}, {}, {}, nullptr};
        if (stack.empty()) {
            if (!object)
                throw std::runtime_error("The graph must contain a JSON object.");
            f.scope = Scope::Root;
        } else {
            const auto &p = stack.back();
            if (p.scope == Scope::Root) {
                f.section = p.key;
                if (!object && isSection(p.key)) {
                    f.scope = Scope::Records;
                    seen.insert(p.key);
                } else if (atlas && object && p.key == "assignments") {
                    f.scope = Scope::Assignments;
                    seen.insert(p.key);
                } else if (atlas && object && p.key == "root") {
                    f.scope = Scope::Row;
                    seen.insert(p.key);
                }
            } else if (object && (p.scope == Scope::Records || p.scope == Scope::Assignments)) {
                f.section = p.section;
                f.scope = Scope::Row;
                if (p.scope == Scope::Assignments)
                    f.assignment = p.key;
            }
        }
        if (f.scope == Scope::Row)
            f.row = Json::object();
        stack.push_back(std::move(f));
        return true;
    }
    bool end() {
        const auto &f = stack.back();
        if (f.scope == Scope::Row)
            consume(f.section, f.assignment, f.row);
        stack.pop_back();
        return true;
    }

  public:
    std::unordered_set<std::string> seen;
    Json flags = Json::object();
    RecordReader(bool atlasInput, Consumer sink) : consume(std::move(sink)), atlas(atlasInput) {}
    bool null() override {
        return scalar(nullptr);
    }
    bool boolean(bool value) override {
        return scalar(value);
    }
    bool number_integer(number_integer_t value) override {
        return scalar(value);
    }
    bool number_unsigned(number_unsigned_t value) override {
        return scalar(value);
    }
    bool number_float(number_float_t value, const string_t &) override {
        return scalar(value);
    }
    bool string(string_t &value) override {
        if (!stack.empty() && stack.back().scope == Scope::Row)
            return scalar(std::move(value));
        return true;
    }
    bool binary(binary_t &) override {
        return true;
    }
    bool start_object(std::size_t) override {
        return start(true);
    }
    bool key(string_t &key) override {
        auto &f = stack.back();
        if (f.scope != Scope::Ignore)
            f.key = std::move(key);
        return true;
    }
    bool end_object() override {
        return end();
    }
    bool start_array(std::size_t) override {
        return start(false);
    }
    bool end_array() override {
        return end();
    }
    bool parse_error(std::size_t pos, const std::string &,
                     const nlohmann::detail::exception &) override {
        throw std::runtime_error("Invalid graph JSON near byte " + std::to_string(pos) + ".");
    }
};
using Reader = RecordReader<false>;
using AtlasDisplayReader = RecordReader<true>;
}
