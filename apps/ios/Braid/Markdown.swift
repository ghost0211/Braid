import SwiftUI

/// Block layout is native SwiftUI. Foundation handles emphasis, escapes, inline code and links.
enum MarkdownBlock: Equatable {
    case paragraph(String)
    case heading(Int, String)
    case quote(String)
    case list(Int, String, String)
    case divider
    case code(String, String)
    case table([[String]])

    static func parse(_ source: String) -> [Self] {
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var blocks: [Self] = []
        var paragraph: [String] = []
        var i = 0
        func flush() {
            if !paragraph.isEmpty {
                blocks.append(.paragraph(paragraph.joined(separator: "\n")))
                paragraph.removeAll(keepingCapacity: true)
            }
        }
        func cells(_ line: String) -> [String] {
            var row = line.trimmingCharacters(in: .whitespaces)
            if row.first == "|" { row.removeFirst() }
            if row.last == "|" && !row.hasSuffix("\\|") { row.removeLast() }
            var columns = [""]
            var inCode = false
            for char in row {
                if char == "`" { inCode.toggle() }
                if char == "|", !inCode, columns.last?.last != "\\" {
                    columns.append("")
                } else {
                    columns[columns.count - 1].append(char)
                }
            }
            return columns.map { $0.trimmingCharacters(in: .whitespaces) }
        }
        while i < lines.count {
            let original = lines[i]
            let line = original.trimmingCharacters(in: .whitespaces)
            i += 1
            if line.isEmpty { flush(); continue }
            if line.hasPrefix("```") || line.hasPrefix("~~~") {
                flush()
                let fence = String(line.prefix { $0 == line.first })
                let language = line.dropFirst(fence.count).trimmingCharacters(in: .whitespaces)
                var code: [String] = []
                while i < lines.count {
                    let current = lines[i]
                    i += 1
                    let closing = current.trimmingCharacters(in: .whitespaces)
                    if closing.hasPrefix(fence) && closing.allSatisfy({ $0 == fence.first }) { break }
                    code.append(current)
                }
                blocks.append(.code(language, code.joined(separator: "\n")))
                continue
            }
            if line.contains("|"), i < lines.count, lines[i].contains("|") {
                let headers = cells(line)
                let separators = cells(lines[i])
                if headers.count == separators.count && separators.allSatisfy({
                    let value = $0.trimmingCharacters(in: CharacterSet(charactersIn: ":"))
                    return !value.isEmpty && value.allSatisfy { $0 == "-" }
                }) {
                    flush()
                    i += 1
                    var rows = [headers]
                    while i < lines.count, lines[i].contains("|"),
                          !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                        rows.append(cells(lines[i]))
                        i += 1
                    }
                    blocks.append(.table(rows))
                    continue
                }
            }
            let hashes = line.prefix { $0 == "#" }.count
            if (1...6).contains(hashes), line.dropFirst(hashes).first == " " {
                flush()
                blocks.append(.heading(hashes, String(line.dropFirst(hashes + 1))))
            } else if line.hasPrefix(">") {
                flush()
                var quote = [String(line.dropFirst()).trimmingCharacters(in: .whitespaces)]
                while i < lines.count {
                    let next = lines[i].trimmingCharacters(in: .whitespaces)
                    guard next.hasPrefix(">") else { break }
                    quote.append(String(next.dropFirst()).trimmingCharacters(in: .whitespaces))
                    i += 1
                }
                blocks.append(.quote(quote.joined(separator: "\n")))
            } else if line.count >= 3, let first = line.first, "-*_".contains(first),
                      line.allSatisfy({ $0 == first }) {
                flush()
                blocks.append(.divider)
            } else if let space = line.firstIndex(of: " "),
                      let marker = listMarker(String(line[..<space])) {
                flush()
                var text = String(line[line.index(after: space)...])
                var bullet = marker
                if text.hasPrefix("[ ] ") || text.lowercased().hasPrefix("[x] ") {
                    bullet = text.hasPrefix("[ ] ") ? "☐" : "☑"
                    text = String(text.dropFirst(4))
                }
                let indent = original.prefix { $0.isWhitespace }.count / 2
                blocks.append(.list(min(6, indent), bullet, text))
            } else {
                paragraph.append(original)
            }
        }
        flush()
        return blocks
    }

    private static func listMarker(_ marker: String) -> String? {
        if ["-", "+", "*"].contains(marker) { return "•" }
        guard marker.last == "." || marker.last == ")", Int(marker.dropLast()) != nil else { return nil }
        return marker
    }

    static func inline(_ source: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard var value = try? AttributedString(markdown: source, options: options) else {
            return AttributedString(source)
        }
        for run in value.runs {
            if let link = run.link {
                if ["http", "https"].contains(link.scheme?.lowercased() ?? ""), link.host != nil {
                    value[run.range].underlineStyle = .single
                } else {
                    value[run.range].link = nil
                }
            }
            if run.inlinePresentationIntent?.contains(.code) == true {
                value[run.range].font = .system(.callout, design: .monospaced)
                value[run.range].backgroundColor = Color.secondary.opacity(0.12)
            }
        }
        return value
    }
}

struct CopyButton: View {
    let value: String
    var labeled = false
    @State private var copied = false

    var body: some View {
        Button {
            UIPasteboard.general.string = value
            copied = true
        } label: {
            HStack(spacing: 4) {
                Image(systemName: copied ? "checkmark" : "doc.on.doc")
                if labeled { Text(copied ? "已复制" : "复制") }
            }.frame(minWidth: 28, minHeight: 28).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(copied ? "已复制" : "复制")
        .task(id: copied) {
            if copied {
                try? await Task.sleep(for: .seconds(1.5))
                copied = false
            }
        }
    }
}

struct MarkdownView: View, Equatable {
    let source: String

    var body: some View {
        let blocks = MarkdownBlock.parse(source)
        VStack(alignment: .leading, spacing: 10) {
            ForEach(blocks.indices, id: \.self) { index in
                render(blocks[index])
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .lineSpacing(3)
        .textSelection(.enabled)
        .environment(\.openURL, OpenURLAction { url in
            ["http", "https"].contains(url.scheme?.lowercased() ?? "") ? .systemAction : .discarded
        })
    }

    @ViewBuilder private func render(_ block: MarkdownBlock) -> some View {
        switch block {
        case .paragraph(let body): Text(MarkdownBlock.inline(body))
        case .heading(let level, let text):
            Text(MarkdownBlock.inline(text))
                .font([Font.title2, .title3, .headline, .body, .callout, .subheadline][level - 1].bold())
                .accessibilityAddTraits(.isHeader).padding(.top, 3)
        case .quote(let text):
            Text(MarkdownBlock.inline(text)).foregroundStyle(.secondary).padding(.leading, 12)
                .overlay(alignment: .leading) { Capsule().fill(.indigo.opacity(0.55)).frame(width: 3) }
        case .list(let depth, let marker, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker).foregroundStyle(.secondary)
                Text(MarkdownBlock.inline(text))
            }.padding(.leading, CGFloat(depth * 14))
        case .divider: Divider().padding(.vertical, 4)
        case .code(let language, let body):
            CodeBlock(language: language, text: body)
        case .table(let rows):
            ScrollView(.horizontal) {
                Grid(alignment: .topLeading, horizontalSpacing: 0, verticalSpacing: 0) {
                    ForEach(rows.indices, id: \.self) { row in
                        GridRow {
                            ForEach(rows[row].indices, id: \.self) { column in
                                Text(MarkdownBlock.inline(rows[row][column]))
                                    .font(row == 0 ? .subheadline.bold() : .subheadline)
                                    .frame(maxWidth: 240, alignment: .leading)
                                    .fixedSize(horizontal: false, vertical: true)
                                    .padding(.horizontal, 10).padding(.vertical, 8)
                            }
                        }.background(Color.secondary.opacity(row == 0 ? 0.14 : row.isMultiple(of: 2) ? 0.05 : 0))
                        if row < rows.count - 1 { Divider().gridCellUnsizedAxes(.horizontal) }
                    }
                }
                .clipShape(.rect(cornerRadius: 8))
                .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(.quaternary))
            }.frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

struct CodeBlock: View {
    let language: String
    let text: String

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(language.isEmpty ? "代码" : language).fontWeight(.medium)
                Spacer()
                CopyButton(value: text, labeled: true)
            }.font(.caption).foregroundStyle(.secondary).padding(.horizontal, 12).padding(.vertical, 3)
                .background(.quaternary.opacity(0.6))
            ScrollView(.horizontal) {
                Text(verbatim: text).font(.system(.footnote, design: .monospaced))
                    .fixedSize().textSelection(.enabled).padding(12)
            }.frame(maxWidth: .infinity, alignment: .leading)
        }.background(Color.secondary.opacity(0.07), in: RoundedRectangle(cornerRadius: 10))
            .clipShape(.rect(cornerRadius: 10))
    }
}
