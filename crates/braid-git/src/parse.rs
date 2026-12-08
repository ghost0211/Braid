use std::collections::HashMap;

use braid_protocol::FileChangeKind;

use crate::{GitError, Result};

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ParsedChange {
    pub(crate) path: String,
    pub(crate) old_path: Option<String>,
    pub(crate) change: FileChangeKind,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct Numstat {
    pub(crate) additions: u64,
    pub(crate) deletions: u64,
    pub(crate) binary: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ParsedStatus {
    pub(crate) branch: Option<String>,
    pub(crate) ahead: u32,
    pub(crate) behind: u32,
    pub(crate) changed: u32,
    pub(crate) untracked: u32,
}

pub(crate) fn parse_status(output: &[u8]) -> Result<ParsedStatus> {
    let records: Vec<&[u8]> = output.split(|byte| *byte == 0).collect();
    let mut branch = None;
    let mut ahead = 0;
    let mut behind = 0;
    let mut changed = 0u32;
    let mut untracked = 0u32;
    let mut index = 0;

    while index < records.len() {
        let record = records[index];
        if record.is_empty() {
            index += 1;
            continue;
        }

        if let Some(value) = record.strip_prefix(b"# branch.head ") {
            let value = String::from_utf8_lossy(value);
            if value != "(detached)" {
                branch = Some(value.into_owned());
            }
        } else if let Some(value) = record.strip_prefix(b"# branch.ab ") {
            let value = std::str::from_utf8(value)
                .map_err(|_| GitError::InvalidOutput("branch tracking data is not UTF-8".into()))?;
            let mut fields = value.split_whitespace();
            let ahead_field = fields
                .next()
                .ok_or_else(|| GitError::InvalidOutput("missing ahead count".into()))?;
            let behind_field = fields
                .next()
                .ok_or_else(|| GitError::InvalidOutput("missing behind count".into()))?;
            ahead = parse_count(
                ahead_field
                    .strip_prefix('+')
                    .ok_or_else(|| GitError::InvalidOutput("invalid ahead count".into()))?,
                "ahead",
            )?;
            behind = parse_count(
                behind_field
                    .strip_prefix('-')
                    .ok_or_else(|| GitError::InvalidOutput("invalid behind count".into()))?,
                "behind",
            )?;
        } else if record.starts_with(b"# ") {
            // Other stable headers (branch.oid, branch.upstream, ...) do not
            // contribute to the GitStatus shape.
        } else {
            match record[0] {
                b'1' | b'u' => {
                    changed = changed.saturating_add(1);
                    index += 1;
                }
                b'2' => {
                    // A rename entry is followed by the original path as a
                    // separate NUL-terminated field.
                    changed = changed.saturating_add(1);
                    index += 2;
                }
                b'?' => {
                    untracked = untracked.saturating_add(1);
                    index += 1;
                }
                b'!' => index += 1,
                _ => {
                    return Err(GitError::InvalidOutput(format!(
                        "unknown porcelain v2 status record: {}",
                        String::from_utf8_lossy(record)
                    )));
                }
            }
            continue;
        }

        index += 1;
    }

    Ok(ParsedStatus {
        branch,
        ahead,
        behind,
        changed,
        untracked,
    })
}

fn parse_count(value: &str, label: &str) -> Result<u32> {
    value.parse::<u32>().map_err(|_| {
        GitError::InvalidOutput(format!(
            "invalid {label} count in porcelain v2 status: {value}"
        ))
    })
}

/// Git emits raw changes first, then numstat. NUL fields keep tabs, spaces
/// and leading colons in paths unambiguous.
pub(crate) fn parse_raw_numstat(
    output: &[u8],
) -> Result<(Vec<ParsedChange>, HashMap<String, Numstat>)> {
    let fields = non_empty_nul_fields(output);
    let mut changes = Vec::new();
    let mut index = 0;

    while let Some(header) = fields.get(index).filter(|header| header.starts_with(b":")) {
        let code = header
            .rsplit(|byte| *byte == b' ')
            .next()
            .and_then(|status| status.first())
            .copied()
            .ok_or_else(|| GitError::InvalidOutput("empty raw diff record".into()))?;

        if matches!(code, b'R' | b'C') {
            if index + 2 >= fields.len() {
                return Err(GitError::InvalidOutput(
                    "truncated rename in raw diff output".into(),
                ));
            }
            let from = path_string(fields[index + 1]);
            let path = path_string(fields[index + 2]);
            let change = if code == b'R' {
                FileChangeKind::Renamed { from: from.clone() }
            } else {
                FileChangeKind::Added
            };
            changes.push(ParsedChange {
                path,
                old_path: (code == b'R').then_some(from),
                change,
            });
            index += 3;
        } else {
            if index + 1 >= fields.len() {
                return Err(GitError::InvalidOutput(
                    "truncated entry in raw diff output".into(),
                ));
            }
            let path = path_string(fields[index + 1]);
            let change = match code {
                b'A' => FileChangeKind::Added,
                b'D' => FileChangeKind::Deleted,
                b'R' => unreachable!(),
                _ => FileChangeKind::Modified,
            };
            changes.push(ParsedChange {
                path,
                old_path: None,
                change,
            });
            index += 2;
        }
    }

    changes.sort_by(|left, right| left.path.cmp(&right.path));
    Ok((changes, parse_numstat(&fields[index..])?))
}

fn parse_numstat(fields: &[&[u8]]) -> Result<HashMap<String, Numstat>> {
    let mut stats = HashMap::new();
    let mut index = 0;

    while index < fields.len() {
        let record = fields[index];
        let first_tab = record
            .iter()
            .position(|byte| *byte == b'\t')
            .ok_or_else(|| {
                GitError::InvalidOutput("numstat record has no field separator".into())
            })?;
        let second_tab = record[first_tab + 1..]
            .iter()
            .position(|byte| *byte == b'\t')
            .map(|offset| first_tab + 1 + offset)
            .ok_or_else(|| GitError::InvalidOutput("numstat record has too few fields".into()))?;

        let additions = &record[..first_tab];
        let deletions = &record[first_tab + 1..second_tab];
        let path = &record[second_tab + 1..];
        let binary = additions == b"-" || deletions == b"-";
        let stat = Numstat {
            additions: parse_stat_count(additions, "additions")?,
            deletions: parse_stat_count(deletions, "deletions")?,
            binary,
        };

        if path.is_empty() {
            if index + 2 >= fields.len() {
                return Err(GitError::InvalidOutput(
                    "truncated rename in numstat output".into(),
                ));
            }
            let destination = path_string(fields[index + 2]);
            stats.insert(destination, stat);
            index += 3;
        } else {
            stats.insert(path_string(path), stat);
            index += 1;
        }
    }

    Ok(stats)
}

fn parse_stat_count(value: &[u8], label: &str) -> Result<u64> {
    if value == b"-" {
        return Ok(0);
    }
    std::str::from_utf8(value)
        .map_err(|_| GitError::InvalidOutput(format!("{label} count is not ASCII")))?
        .parse::<u64>()
        .map_err(|_| {
            GitError::InvalidOutput(format!(
                "invalid {label} count in numstat output: {}",
                String::from_utf8_lossy(value)
            ))
        })
}

fn non_empty_nul_fields(output: &[u8]) -> Vec<&[u8]> {
    output
        .split(|byte| *byte == 0)
        .filter(|field| !field.is_empty())
        .collect()
}

fn path_string(value: &[u8]) -> String {
    String::from_utf8_lossy(value).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_rename_and_original_path_fields() {
        let (changes, stats) = parse_raw_numstat(
            concat!(
                ":100644 100644 abcd efab M\0a.txt\0",
                ":100644 100644 abcd efab R064\0old name\0new name\0",
                ":000000 100644 0000 efab A\0中文.txt\0",
                "1\t2\ta.txt\0-\t-\t中文.txt\0",
                "3\t4\t\0old name\0new name\0",
            )
            .as_bytes(),
        )
        .unwrap();
        assert!(stats["中文.txt"].binary);
        assert_eq!(stats["new name"].additions, 3);
        assert_eq!(changes.len(), 3);
        assert_eq!(
            changes[1].change,
            FileChangeKind::Renamed {
                from: "old name".into()
            }
        );
        assert_eq!(changes[1].path, "new name");
    }

    #[test]
    fn parses_numstat_renames_and_binary_files() {
        let stats = parse_numstat(&[
            b"1\t2\ta.txt",
            b"-\t-\timage.png",
            b"3\t4\t",
            b"old.txt",
            b"new.txt",
        ])
        .unwrap();
        assert_eq!(
            stats["a.txt"],
            Numstat {
                additions: 1,
                deletions: 2,
                binary: false
            }
        );
        assert!(stats["image.png"].binary);
        assert_eq!(stats["new.txt"].additions, 3);
    }

    #[test]
    fn parses_status_without_treating_rename_source_as_a_record() {
        let status = parse_status(
            b"# branch.oid abc\0# branch.head main\0# branch.ab +2 -1\0\
              2 R. N... 100644 100644 100644 abc def R100 new\0?leading\0\
              ? untracked.txt\0",
        )
        .unwrap();
        assert_eq!(status.branch.as_deref(), Some("main"));
        assert_eq!((status.ahead, status.behind), (2, 1));
        assert_eq!(status.changed, 1);
        assert_eq!(status.untracked, 1);
    }
}
