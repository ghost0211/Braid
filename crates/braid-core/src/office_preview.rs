//! Lightweight, zero-extra-dependency read-only preview extractors for Office Open XML
//! archives (`.xlsx` workbooks and `.docx` documents) using the workspace `zip` crate.

use std::collections::HashMap;
use std::io::{Cursor, Read};

use serde_json::json;
use zip::ZipArchive;

/// Synthetic MIME type returned in `FileReadResult.mime_type` when `text` contains structured
/// JSON sheets extracted from an `.xlsx` workbook.
pub const XLSX_PREVIEW_MIME: &str = "application/vnd.braid.xlsx-preview+json";
/// Synthetic MIME type returned in `FileReadResult.mime_type` when `text` contains extracted
/// Markdown/text preview from a `.docx` document.
pub const DOCX_PREVIEW_MIME: &str = "application/vnd.braid.docx-preview+markdown";

const MAX_XML_ENTRY_BYTES: u64 = 8 * 1024 * 1024;
const MAX_SHEETS: usize = 20;
const MAX_ROWS_PER_SHEET: usize = 500;
const MAX_COLS_PER_SHEET: usize = 50;
const MAX_DOCX_OUTPUT_CHARS: usize = 200_000;

/// Extracts a bounded JSON table preview from an `.xlsx` archive.
pub fn extract_xlsx_preview_json(bytes: &[u8]) -> Result<String, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|err| format!("无法打开 XLSX 压缩包：{err}"))?;

    let shared_strings = read_zip_xml(&mut archive, "xl/sharedStrings.xml")
        .ok()
        .map(|xml| parse_shared_strings(&xml))
        .unwrap_or_default();

    let sheet_targets = resolve_xlsx_sheets(&mut archive);
    if sheet_targets.is_empty() {
        return Err("XLSX 文件中未找到可预览的工作表。".into());
    }

    let truncated_sheets = sheet_targets.len() > MAX_SHEETS;
    let mut sheets_json = Vec::with_capacity(sheet_targets.len().min(MAX_SHEETS));

    for (name, path) in sheet_targets.into_iter().take(MAX_SHEETS) {
        let Ok(xml) = read_zip_xml(&mut archive, &path) else {
            continue;
        };
        let parsed = parse_worksheet(&xml, &shared_strings);
        sheets_json.push(json!({
            "name": name,
            "rows": parsed.rows,
            "totalRows": parsed.total_rows,
            "totalCols": parsed.total_cols,
            "truncated": parsed.truncated,
        }));
    }

    if sheets_json.is_empty() {
        return Err("XLSX 工作表内容无法读取或超出预览体积上限。".into());
    }

    Ok(json!({
        "sheets": sheets_json,
        "truncatedSheets": truncated_sheets,
    })
    .to_string())
}

/// Extracts a clean Markdown preview (headings, paragraphs, lists, and GFM tables) from a `.docx` archive.
pub fn extract_docx_preview_markdown(bytes: &[u8]) -> Result<String, String> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|err| format!("无法打开 DOCX 压缩包：{err}"))?;
    let xml = read_zip_xml(&mut archive, "word/document.xml")
        .map_err(|err| format!("读取 DOCX 正文失败：{err}"))?;

    let body = extract_first_element_inner(&xml, "body").unwrap_or(&xml);
    let mut blocks: Vec<String> = Vec::new();
    let mut chars_written: usize = 0;
    let mut truncated = false;

    for (tag, inner) in iter_direct_elements(body, &["p", "tbl"]) {
        if chars_written >= MAX_DOCX_OUTPUT_CHARS {
            truncated = true;
            break;
        }
        let block = if tag == "tbl" {
            render_docx_table(inner)
        } else {
            render_docx_paragraph(inner)
        };
        if let Some(text) = block {
            chars_written = chars_written.saturating_add(text.chars().count());
            blocks.push(text);
        }
    }

    if truncated {
        blocks.push("> *（文档内容较长，预览已自动截断，请点击「在外部打开」查看全文。）*".into());
    }

    if blocks.is_empty() {
        return Ok(String::new());
    }
    Ok(blocks.join("\n\n"))
}

fn read_zip_xml(archive: &mut ZipArchive<Cursor<&[u8]>>, name: &str) -> Result<String, String> {
    let entry = archive
        .by_name(name)
        .map_err(|err| format!("缺少条目 {name}: {err}"))?;
    if entry.size() > MAX_XML_ENTRY_BYTES {
        return Err(format!("条目 {name} 超过预览大小上限"));
    }
    let mut limited = entry.take(MAX_XML_ENTRY_BYTES + 1);
    let mut buf = Vec::new();
    limited
        .read_to_end(&mut buf)
        .map_err(|err| format!("读取条目 {name} 失败：{err}"))?;
    if buf.len() as u64 > MAX_XML_ENTRY_BYTES {
        return Err(format!("条目 {name} 解压后超过预览大小上限"));
    }
    Ok(String::from_utf8_lossy(&buf).into_owned())
}

fn resolve_xlsx_sheets(archive: &mut ZipArchive<Cursor<&[u8]>>) -> Vec<(String, String)> {
    let mut rels_map: HashMap<String, String> = HashMap::new();
    if let Ok(rels_xml) = read_zip_xml(archive, "xl/_rels/workbook.xml.rels") {
        for (attrs, _) in iter_elements(&rels_xml, "Relationship") {
            if let (Some(id), Some(target)) = (xml_attr(attrs, "Id"), xml_attr(attrs, "Target")) {
                let normalized = normalize_xlsx_target(&target);
                rels_map.insert(id, normalized);
            }
        }
    }

    let mut out = Vec::new();
    if let Ok(wb_xml) = read_zip_xml(archive, "xl/workbook.xml") {
        for (idx, (attrs, _)) in iter_elements(&wb_xml, "sheet").enumerate() {
            let name = xml_attr(attrs, "name")
                .map(|raw| unescape_xml(&raw))
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| format!("Sheet{}", idx + 1));
            let target = xml_attr(attrs, "r:id")
                .or_else(|| xml_attr(attrs, "id"))
                .and_then(|rid| rels_map.get(&rid).cloned())
                .unwrap_or_else(|| format!("xl/worksheets/sheet{}.xml", idx + 1));
            out.push((name, target));
        }
    }

    if !out.is_empty() {
        return out;
    }

    let mut fallback: Vec<String> = (0..archive.len())
        .filter_map(|idx| {
            archive
                .by_index(idx)
                .ok()
                .and_then(|f| f.name().ok().map(|s| s.into_owned()))
        })
        .filter(|name| name.starts_with("xl/worksheets/sheet") && name.ends_with(".xml"))
        .collect();
    fallback.sort();
    fallback
        .into_iter()
        .enumerate()
        .map(|(idx, path)| (format!("Sheet{}", idx + 1), path))
        .collect()
}

fn normalize_xlsx_target(target: &str) -> String {
    let clean = target.trim().replace('\\', "/");
    let stripped = clean.trim_start_matches('/');
    if stripped.starts_with("xl/") {
        stripped.to_owned()
    } else if let Some(rest) = stripped.strip_prefix("../") {
        rest.to_owned()
    } else {
        format!("xl/{stripped}")
    }
}

fn parse_shared_strings(xml: &str) -> Vec<String> {
    let mut strings = Vec::new();
    for (_, si_inner) in iter_elements(xml, "si") {
        let mut combined = String::new();
        for (_, t_inner) in iter_elements(si_inner, "t") {
            combined.push_str(&unescape_xml(t_inner));
        }
        strings.push(combined);
    }
    strings
}

struct ParsedWorksheet {
    rows: Vec<Vec<String>>,
    total_rows: usize,
    total_cols: usize,
    truncated: bool,
}

fn parse_worksheet(xml: &str, shared_strings: &[String]) -> ParsedWorksheet {
    let data = extract_first_element_inner(xml, "sheetData").unwrap_or(xml);
    let mut rows: Vec<Vec<String>> = Vec::new();
    let mut total_rows: usize = 0;
    let mut total_cols: usize = 0;
    let mut truncated = false;

    for (_, row_inner) in iter_elements(data, "row") {
        total_rows += 1;
        if rows.len() >= MAX_ROWS_PER_SHEET {
            truncated = true;
            continue;
        }
        let mut cells: Vec<String> = Vec::new();
        let mut sequential_col: usize = 0;

        for (attrs, cell_inner) in iter_elements(row_inner, "c") {
            let col_idx = xml_attr(attrs, "r")
                .and_then(|r| cell_ref_col_index(&r))
                .unwrap_or(sequential_col);
            sequential_col = col_idx + 1;
            total_cols = total_cols.max(col_idx + 1);

            if col_idx >= MAX_COLS_PER_SHEET {
                truncated = true;
                continue;
            }
            let cell_type = xml_attr(attrs, "t").unwrap_or_default();
            let value = extract_cell_value(cell_inner, &cell_type, shared_strings);
            if cells.len() <= col_idx {
                cells.resize(col_idx + 1, String::new());
            }
            cells[col_idx] = value;
        }

        while cells.last().is_some_and(String::is_empty) {
            cells.pop();
        }
        if !cells.is_empty() || !rows.is_empty() {
            rows.push(cells);
        }
    }

    // Trim trailing completely empty rows.
    while rows.last().is_some_and(Vec::is_empty) {
        rows.pop();
    }

    let capped_cols = total_cols.min(MAX_COLS_PER_SHEET);
    for row in &mut rows {
        if row.len() < capped_cols {
            row.resize(capped_cols, String::new());
        }
    }

    ParsedWorksheet {
        rows,
        total_rows,
        total_cols,
        truncated,
    }
}

fn cell_ref_col_index(cell_ref: &str) -> Option<usize> {
    let mut col: usize = 0;
    let mut saw_letter = false;
    for byte in cell_ref.bytes() {
        if byte.is_ascii_alphabetic() {
            saw_letter = true;
            let digit = (byte.to_ascii_uppercase() - b'A') as usize + 1;
            col = col.checked_mul(26)?.checked_add(digit)?;
        } else {
            break;
        }
    }
    saw_letter.then(|| col - 1)
}

fn extract_cell_value(inner: &str, cell_type: &str, shared_strings: &[String]) -> String {
    match cell_type {
        "s" => extract_first_element_inner(inner, "v")
            .and_then(|v| v.trim().parse::<usize>().ok())
            .and_then(|idx| shared_strings.get(idx))
            .cloned()
            .unwrap_or_default(),
        "inlineStr" => {
            let mut text = String::new();
            for (_, t_inner) in iter_elements(inner, "t") {
                text.push_str(&unescape_xml(t_inner));
            }
            text
        }
        "b" => match extract_first_element_inner(inner, "v").map(str::trim) {
            Some("1") => "TRUE".to_owned(),
            Some("0") => "FALSE".to_owned(),
            Some(other) => unescape_xml(other),
            None => String::new(),
        },
        _ => extract_first_element_inner(inner, "v")
            .map(unescape_xml)
            .unwrap_or_default(),
    }
}

fn render_docx_paragraph(inner: &str) -> Option<String> {
    let text = collect_docx_paragraph_text(inner);
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return None;
    }

    let ppr = extract_first_element_inner(inner, "pPr").unwrap_or("");
    let style = iter_elements(ppr, "pStyle")
        .next()
        .and_then(|(attrs, _)| xml_attr(attrs, "w:val").or_else(|| xml_attr(attrs, "val")))
        .unwrap_or_default();
    let style_lower = style.to_ascii_lowercase();

    if style_lower == "title" || style_lower == "heading1" || style_lower == "1" {
        return Some(format!("# {trimmed}"));
    }
    if style_lower == "subtitle" || style_lower == "heading2" || style_lower == "2" {
        return Some(format!("## {trimmed}"));
    }
    if style_lower == "heading3" || style_lower == "3" {
        return Some(format!("### {trimmed}"));
    }
    if style_lower.starts_with("heading") && style_lower.len() > 7 {
        return Some(format!("#### {trimmed}"));
    }

    let is_list =
        extract_first_element_inner(ppr, "numPr").is_some() || style_lower.contains("list");
    if is_list {
        return Some(format!("- {trimmed}"));
    }

    Some(trimmed.to_owned())
}

fn collect_docx_paragraph_text(inner: &str) -> String {
    let mut out = String::new();
    let bytes = inner.as_bytes();
    let mut pos = 0;

    while pos < bytes.len() {
        let Some(rel_lt) = inner[pos..].find('<') else {
            break;
        };
        let lt = pos + rel_lt;
        let Some(rel_gt) = inner[lt..].find('>') else {
            break;
        };
        let gt = lt + rel_gt;
        let tag_raw = inner[lt + 1..gt].trim();
        pos = gt + 1;

        if tag_raw.is_empty()
            || tag_raw.starts_with('/')
            || tag_raw.starts_with('?')
            || tag_raw.starts_with('!')
        {
            continue;
        }
        let self_closing = tag_raw.ends_with('/');
        let tag_body = tag_raw.trim_end_matches('/').trim();
        let full_name = tag_body.split_whitespace().next().unwrap_or("");
        let local = local_tag_name(full_name);

        match local {
            "t" if !self_closing => {
                if let Some((content, next_pos)) = read_until_close(inner, pos, full_name) {
                    out.push_str(&unescape_xml(content));
                    pos = next_pos;
                }
            }
            "tab" => out.push_str("    "),
            "br" | "cr" => out.push_str("  \n"),
            _ => {}
        }
    }

    out
}

fn render_docx_table(inner: &str) -> Option<String> {
    let mut rows: Vec<Vec<String>> = Vec::new();
    for (_, tr_inner) in iter_direct_elements(inner, &["tr"]) {
        let mut cells = Vec::new();
        for (_, tc_inner) in iter_direct_elements(tr_inner, &["tc"]) {
            let mut parts = Vec::new();
            for (_, p_inner) in iter_elements(tc_inner, "p") {
                let text = collect_docx_paragraph_text(p_inner);
                let clean = text.trim().replace('\n', " ");
                if !clean.is_empty() {
                    parts.push(clean);
                }
            }
            cells.push(parts.join(" ").replace('|', "\\|"));
        }
        if !cells.is_empty() {
            rows.push(cells);
        }
    }
    if rows.is_empty() {
        return None;
    }

    let col_count = rows.iter().map(Vec::len).max().unwrap_or(0);
    if col_count == 0 {
        return None;
    }
    for row in &mut rows {
        row.resize(col_count, String::new());
    }

    let mut md = String::new();
    md.push_str("| ");
    md.push_str(&rows[0].join(" | "));
    md.push_str(" |\n| ");
    md.push_str(&vec!["---"; col_count].join(" | "));
    md.push_str(" |");
    for row in rows.iter().skip(1) {
        md.push_str("\n| ");
        md.push_str(&row.join(" | "));
        md.push_str(" |");
    }
    Some(md)
}

fn local_tag_name(name: &str) -> &str {
    name.rsplit_once(':').map_or(name, |(_, local)| local)
}

fn xml_attr(attrs: &str, name: &str) -> Option<String> {
    let mut rest = attrs;
    while !rest.is_empty() {
        rest = rest.trim_start();
        if rest.is_empty() {
            break;
        }
        let eq = rest.find('=')?;
        let key = rest[..eq].trim();
        let after_eq = rest[eq + 1..].trim_start();
        let quote = after_eq.as_bytes().first().copied()?;
        if quote != b'"' && quote != b'\'' {
            return None;
        }
        let value_rest = &after_eq[1..];
        let close = value_rest.find(quote as char)?;
        let val = &value_rest[..close];
        if key == name {
            return Some(val.to_owned());
        }
        rest = &value_rest[close + 1..];
    }
    None
}

fn unescape_xml(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let tail = &rest[amp + 1..];
        if let Some(semi) = tail.find(';') {
            let entity = &tail[..semi];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &tail[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = tail;
    }
    out.push_str(rest);
    out
}

fn read_until_close<'a>(xml: &'a str, start: usize, full_name: &str) -> Option<(&'a str, usize)> {
    let target_local = local_tag_name(full_name);
    let mut depth: usize = 1;
    let mut pos = start;
    while pos < xml.len() {
        let rel_lt = xml[pos..].find('<')?;
        let lt = pos + rel_lt;
        let rel_gt = xml[lt..].find('>')?;
        let gt = lt + rel_gt;
        let raw = xml[lt + 1..gt].trim();
        if let Some(close_name) = raw.strip_prefix('/') {
            let close_name = close_name.trim();
            if local_tag_name(close_name) == target_local {
                depth -= 1;
                if depth == 0 {
                    return Some((&xml[start..lt], gt + 1));
                }
            }
        } else if !raw.starts_with('?') && !raw.starts_with('!') && !raw.ends_with('/') {
            let open_name = raw.split_whitespace().next().unwrap_or("");
            if local_tag_name(open_name) == target_local {
                depth += 1;
            }
        }
        pos = gt + 1;
    }
    None
}

fn extract_first_element_inner<'a>(xml: &'a str, target_local: &str) -> Option<&'a str> {
    iter_elements(xml, target_local)
        .next()
        .map(|(_, inner)| inner)
}

fn iter_elements<'a, 'b>(
    xml: &'a str,
    target_local: &'b str,
) -> impl Iterator<Item = (&'a str, &'a str)> + use<'a, 'b> {
    let mut pos = 0;
    std::iter::from_fn(move || {
        while pos < xml.len() {
            let rel_lt = xml[pos..].find('<')?;
            let lt = pos + rel_lt;
            let rel_gt = xml[lt..].find('>')?;
            let gt = lt + rel_gt;
            let raw = xml[lt + 1..gt].trim();
            pos = gt + 1;

            if raw.is_empty()
                || raw.starts_with('/')
                || raw.starts_with('?')
                || raw.starts_with('!')
            {
                continue;
            }
            let self_closing = raw.ends_with('/');
            let body = raw.trim_end_matches('/').trim();
            let (full_name, attrs) = match body.find(char::is_whitespace) {
                Some(idx) => (&body[..idx], body[idx..].trim()),
                None => (body, ""),
            };
            if local_tag_name(full_name) != target_local {
                continue;
            }
            if self_closing {
                return Some((attrs, ""));
            }
            if let Some((inner, next_pos)) = read_until_close(xml, pos, full_name) {
                pos = next_pos;
                return Some((attrs, inner));
            }
            return None;
        }
        None
    })
}

fn iter_direct_elements<'a>(
    xml: &'a str,
    targets: &'a [&'a str],
) -> impl Iterator<Item = (&'a str, &'a str)> + 'a {
    let mut pos = 0;
    std::iter::from_fn(move || {
        while pos < xml.len() {
            let rel_lt = xml[pos..].find('<')?;
            let lt = pos + rel_lt;
            let rel_gt = xml[lt..].find('>')?;
            let gt = lt + rel_gt;
            let raw = xml[lt + 1..gt].trim();
            pos = gt + 1;

            if raw.is_empty()
                || raw.starts_with('/')
                || raw.starts_with('?')
                || raw.starts_with('!')
            {
                continue;
            }
            let self_closing = raw.ends_with('/');
            let body = raw.trim_end_matches('/').trim();
            let full_name = body.split_whitespace().next().unwrap_or("");
            let local = local_tag_name(full_name);

            if let Some(&matched) = targets.iter().find(|&&t| t == local) {
                if self_closing {
                    return Some((matched, ""));
                }
                if let Some((inner, next_pos)) = read_until_close(xml, pos, full_name) {
                    pos = next_pos;
                    return Some((matched, inner));
                }
                return None;
            } else if !self_closing
                && let Some((_, next_pos)) = read_until_close(xml, pos, full_name)
            {
                pos = next_pos;
            }
        }
        None
    })
}

#[cfg(test)]
mod tests {
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    use super::*;

    fn build_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut writer = zip::ZipWriter::new(Cursor::new(&mut buf));
            let options = SimpleFileOptions::default();
            for (name, content) in entries {
                writer.start_file(*name, options).expect("start_file");
                writer.write_all(content.as_bytes()).expect("write_all");
            }
            writer.finish().expect("finish zip");
        }
        buf
    }

    #[test]
    fn extracts_multi_sheet_xlsx_with_shared_inline_boolean_and_sparse_cells() {
        let bytes = build_zip(&[
            (
                "xl/workbook.xml",
                r#"<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="核查汇总" sheetId="1" r:id="rId1"/><sheet name="明细" sheetId="2" r:id="rId2"/></sheets></workbook>"#,
            ),
            (
                "xl/_rels/workbook.xml.rels",
                r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Target="worksheets/sheet2.xml"/></Relationships>"#,
            ),
            (
                "xl/sharedStrings.xml",
                r#"<sst><si><t>项目 &amp; 名称</t></si><si><t>金额</t></si><si><t>状态</t></si><si><t>浦东稽核</t></si></sst>"#,
            ),
            (
                "xl/worksheets/sheet1.xml",
                r#"<worksheet><sheetData>
                    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="D1" t="s"><v>2</v></c></row>
                    <row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2"><v>42.5</v></c><c r="D2" t="b"><v>1</v></c></row>
                </sheetData></worksheet>"#,
            ),
            (
                "xl/worksheets/sheet2.xml",
                r#"<worksheet><sheetData>
                    <row r="1"><c r="A1" t="inlineStr"><is><t>备注 &lt;OK&gt;</t></is></c></row>
                </sheetData></worksheet>"#,
            ),
        ]);

        let json_str = extract_xlsx_preview_json(&bytes).expect("extract xlsx");
        let parsed: serde_json::Value = serde_json::from_str(&json_str).expect("valid json");
        assert_eq!(parsed["truncatedSheets"], false);
        assert_eq!(parsed["sheets"][0]["name"], "核查汇总");
        assert_eq!(
            parsed["sheets"][0]["rows"][0],
            json!(["项目 & 名称", "金额", "", "状态"])
        );
        assert_eq!(
            parsed["sheets"][0]["rows"][1],
            json!(["浦东稽核", "42.5", "", "TRUE"])
        );
        assert_eq!(parsed["sheets"][1]["name"], "明细");
        assert_eq!(parsed["sheets"][1]["rows"][0], json!(["备注 <OK>"]));
    }

    #[test]
    fn extracts_docx_headings_lists_and_tables_to_markdown() {
        let bytes = build_zip(&[(
            "word/document.xml",
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>
                <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>评审报告</w:t></w:r></w:p>
                <w:p><w:r><w:t>正文 &amp; 说明</w:t></w:r></w:p>
                <w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>要点一</w:t></w:r></w:p>
                <w:tbl>
                    <w:tr><w:tc><w:p><w:r><w:t>列A</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>列B</w:t></w:r></w:p></w:tc></w:tr>
                    <w:tr><w:tc><w:p><w:r><w:t>值1</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>值|2</w:t></w:r></w:p></w:tc></w:tr>
                </w:tbl>
            </w:body></w:document>"#,
        )]);

        let md = extract_docx_preview_markdown(&bytes).expect("extract docx");
        assert!(md.contains("# 评审报告"), "got: {md}");
        assert!(md.contains("正文 & 说明"), "got: {md}");
        assert!(md.contains("- 要点一"), "got: {md}");
        assert!(md.contains("| 列A | 列B |"), "got: {md}");
        assert!(md.contains("| 值1 | 值\\|2 |"), "got: {md}");
    }

    #[test]
    fn rejects_invalid_zip_bytes() {
        assert!(extract_xlsx_preview_json(b"not a zip").is_err());
        assert!(extract_docx_preview_markdown(b"not a zip").is_err());
    }
}
