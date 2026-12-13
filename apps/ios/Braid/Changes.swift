import SwiftUI

struct ChangedFile: Identifiable, Decodable {
    var id: String { path }
    let path: String
    let additions, deletions: Int
    let binary: Bool
}

struct FileDiff: Decodable {
    let unified: String
    let binary: Bool
    var newText: String?
}

struct Changes: View {
    let workspace: Workspace
    let taskID: String
    var initialPath: String?
    @State private var files: [ChangedFile] = []
    @State private var path: [String] = []
    @State private var error: String?
    @State private var loading = true
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack(path: $path) {
            List(files) { file in
                NavigationLink(value: file.path) {
                    HStack {
                        Text(file.path).font(.subheadline.monospaced()).lineLimit(3)
                        Spacer()
                        if file.binary { Text("二进制").font(.caption) }
                        else {
                            Text("+\(file.additions)").foregroundStyle(.green)
                            Text("−\(file.deletions)").foregroundStyle(.red)
                        }
                    }
                }
            }
            .overlay {
                if loading { ProgressView() }
                else if let error { ContentUnavailableView(error, systemImage: "wifi.exclamationmark") }
                else if files.isEmpty { ContentUnavailableView("暂无文件改动", systemImage: "doc.on.doc") }
            }
            .navigationTitle("文件改动 · \(files.count)").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("完成") { dismiss() } }
            .navigationDestination(for: String.self) { filename in
                FileChanges(workspace: workspace, taskID: taskID, filename: filename)
            }
            .refreshable { await load() }
        }
        .task {
            if let initialPath { path = [initialPath] }
            await load()
        }
    }

    private func load() async {
        defer { loading = false }
        do {
            if let api = workspace.api {
                files = try await api.fetch(["tasks", taskID, "diff"])
            } else {
                files = [.init(path: "Dashboard.swift", additions: 2, deletions: 1, binary: false)]
            }
            error = nil
        } catch { self.error = error.localizedDescription }
    }
}

private struct FileChanges: View {
    let workspace: Workspace
    let taskID: String
    let filename: String
    @State private var diff: FileDiff?
    @State private var error: String?
    @State private var preview = false
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        VStack {
            if let diff {
                if diff.binary { ContentUnavailableView("二进制文件", systemImage: "doc") }
                else {
                    if diff.newText != nil {
                        Picker("内容", selection: $preview) {
                            Text("改动").tag(false)
                            Text("最新内容").tag(true)
                        }.pickerStyle(.segmented).padding(.horizontal)
                    }
                    let text = preview ? diff.newText ?? "" : diff.unified
                    let lines = text.components(separatedBy: "\n")
                    GeometryReader { bounds in
                        ScrollView([.horizontal, .vertical]) {
                            LazyVStack(alignment: .leading, spacing: 0) {
                                ForEach(lines.indices, id: \.self) { index in
                                    let line = lines[index]
                                    let color = color(for: line)
                                    HStack(alignment: .top, spacing: 10) {
                                        Text("\(index + 1)").foregroundStyle(.secondary).frame(width: 44, alignment: .trailing)
                                        Text(verbatim: line).fixedSize().textSelection(.enabled)
                                    }
                                    .frame(minWidth: bounds.size.width, alignment: .leading)
                                    .padding(.vertical, 2).background(color.opacity(0.14))
                                }
                            }.font(.system(.footnote, design: .monospaced))
                        }
                    }
                }
            } else if let error { ContentUnavailableView(error, systemImage: "exclamationmark.triangle") }
            else { ProgressView() }
        }
        .navigationTitle(filename).navigationBarTitleDisplayMode(.inline)
        .toolbar {
            if let diff, !diff.binary { CopyButton(value: preview ? diff.newText ?? "" : diff.unified) }
        }
        .task {
            do {
                if let api = workspace.api {
                    diff = try await api.fetch(["tasks", taskID, "diff", "file"],
                                               query: [.init(name: "path", value: filename)])
                } else {
                    diff = FileDiff(unified: "@@ -8,1 +8,2 @@\n-NavigationStack {\n+NavigationSplitView {\n+    TaskList()",
                                    binary: false, newText: "NavigationSplitView {\n    TaskList()\n}")
                }
            } catch { self.error = error.localizedDescription }
        }
    }

    private func color(for line: String) -> Color {
        if preview { return .clear }
        if line.hasPrefix("+") { return .green }
        if line.hasPrefix("-") { return .red }
        if line.hasPrefix("@@") { return .indigo }
        return .clear
    }
}
