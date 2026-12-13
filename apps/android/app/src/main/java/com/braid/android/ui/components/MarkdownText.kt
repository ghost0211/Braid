package com.braid.android.ui.components

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.ClipEntry
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.braid.android.R
import com.braid.android.ui.theme.BraidColors
import com.braid.android.ui.theme.BraidTheme
import kotlinx.coroutines.launch

internal sealed interface MarkdownBlock {
    data class Paragraph(val text: String) : MarkdownBlock
    data class Heading(val level: Int, val text: String) : MarkdownBlock
    data class BulletItem(val indent: Int, val marker: String, val text: String) : MarkdownBlock
    data object Rule : MarkdownBlock
    data class Table(val rows: List<List<String>>) : MarkdownBlock
    data class Quote(val text: String) : MarkdownBlock
    data class CodeFence(val language: String, val code: String) : MarkdownBlock
}

/**
 * Lightweight native Jetpack Compose Markdown renderer supporting fenced code blocks,
 * inline code, bold/italic emphasis, headings, lists, and blockquotes using Braid tokens.
 */
@Composable
fun MarkdownText(
    markdown: String,
    modifier: Modifier = Modifier,
) {
    val colors = BraidTheme.colors
    val blocks = remember(markdown) { parseMarkdownBlocks(markdown) }

    SelectionContainer(modifier = modifier) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for (block in blocks) {
                when (block) {
                    is MarkdownBlock.Heading -> {
                        val size = when (block.level) {
                            1 -> 21.sp
                            2 -> 19.sp
                            3 -> 17.sp
                            4 -> 16.sp
                            5 -> 15.sp
                            else -> 14.sp
                        }
                        Text(
                            text = parseInlineMarkdown(block.text, colors),
                            color = colors.textPrimary,
                            fontSize = size,
                            fontWeight = FontWeight.SemiBold,
                            lineHeight = (size.value + 6f).sp,
                        )
                    }

                    is MarkdownBlock.Paragraph -> {
                        Text(
                            text = parseInlineMarkdown(block.text, colors),
                            color = colors.textPrimary,
                            fontSize = 14.sp,
                            lineHeight = 22.sp,
                        )
                    }

                    is MarkdownBlock.BulletItem -> {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(start = (block.indent * 7).dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = block.marker,
                                color = colors.textSecondary,
                                fontSize = 14.sp,
                                lineHeight = 22.sp,
                                fontFamily = FontFamily.Monospace,
                            )
                            Text(
                                text = parseInlineMarkdown(block.text, colors),
                                color = colors.textPrimary,
                                fontSize = 14.sp,
                                lineHeight = 22.sp,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }

                    is MarkdownBlock.Quote -> {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(6.dp))
                                .background(colors.bgSubtle)
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        ) {
                            Text(
                                text = parseInlineMarkdown(block.text, colors),
                                color = colors.textSecondary,
                                fontSize = 13.sp,
                                lineHeight = 20.sp,
                            )
                        }
                    }

                    MarkdownBlock.Rule -> HorizontalDivider(color = colors.border)
                    is MarkdownBlock.Table -> {
                        val shape = RoundedCornerShape(8.dp)
                        Column(Modifier.clip(shape).border(1.dp, colors.border, shape).horizontalScroll(rememberScrollState())) {
                            block.rows.forEachIndexed { index, cells ->
                                if (index > 0) HorizontalDivider(Modifier.width((160 * cells.size).dp), color = colors.border)
                                Row(if (index == 0) Modifier.background(colors.bgSubtle) else Modifier) {
                                    cells.forEach { cell ->
                                        Text(parseInlineMarkdown(cell, colors), Modifier.width(160.dp).padding(8.dp),
                                            fontWeight = if (index == 0) FontWeight.Bold else FontWeight.Normal,
                                            color = colors.textPrimary, fontSize = 13.sp)
                                    }
                                }
                            }
                        }
                    }
                    is MarkdownBlock.CodeFence -> {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .background(colors.bgCode)
                                .border(1.dp, colors.border, RoundedCornerShape(8.dp)),
                        ) {
                            Row(Modifier.fillMaxWidth().background(colors.bgSubtle).padding(horizontal = 10.dp),
                                verticalAlignment = androidx.compose.ui.Alignment.CenterVertically) {
                                Text(block.language.ifBlank { stringResource(R.string.code_text) }, Modifier.weight(1f),
                                    color = colors.textSecondary, fontSize = 12.sp)
                                CopyButton(block.code)
                            }
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState())
                                    .padding(10.dp),
                            ) {
                                Text(
                                    text = block.code,
                                    color = colors.textCode,
                                    fontSize = 12.sp,
                                    lineHeight = 18.sp,
                                    fontFamily = FontFamily.Monospace,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

internal fun parseMarkdownBlocks(source: String): List<MarkdownBlock> {
    val lines = source.replace("\r\n", "\n").split('\n')
    val blocks = mutableListOf<MarkdownBlock>()
    val paragraphBuffer = mutableListOf<String>()

    fun flushParagraph() {
        if (paragraphBuffer.isNotEmpty()) {
            blocks += MarkdownBlock.Paragraph(paragraphBuffer.joinToString("\n"))
            paragraphBuffer.clear()
        }
    }

    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trim()

        if (trimmed.startsWith("```")) {
            flushParagraph()
            val lang = trimmed.removePrefix("```").trim()
            val codeLines = mutableListOf<String>()
            i++
            while (i < lines.size && !lines[i].trim().startsWith("```")) {
                codeLines += lines[i]
                i++
            }
            blocks += MarkdownBlock.CodeFence(lang, codeLines.joinToString("\n"))
            i++
            continue
        }

        if (trimmed.isEmpty()) {
            flushParagraph()
            i++
            continue
        }

        if (Regex("""(-{3,}|\*{3,}|_{3,})""").matches(trimmed)) {
            flushParagraph()
            blocks += MarkdownBlock.Rule
            i++
            continue
        }
        if ('|' in trimmed && i + 1 < lines.size) {
            fun cells(raw: String) = raw.trim().removePrefix("|").removeSuffix("|")
                .split(Regex("""(?<!\\)\|""")).map { it.trim().replace("\\|", "|") }
            val header = cells(line)
            val delimiter = cells(lines[i + 1])
            if (delimiter.size == header.size && delimiter.all { Regex(":?-+:?").matches(it) }) {
                flushParagraph()
                val rows = mutableListOf(header)
                i += 2
                while (i < lines.size && '|' in lines[i]) {
                    val next = cells(lines[i++])
                    rows.add(List(header.size) { next.getOrNull(it).orEmpty() })
                }
                blocks += MarkdownBlock.Table(rows)
                continue
            }
        }
        val indent = (line.length - line.trimStart().length).coerceAtMost(16)
        val headingMatch = Regex("^(#{1,6})\\s+(.+)$").matchEntire(trimmed)
        if (headingMatch != null) {
            flushParagraph()
            blocks += MarkdownBlock.Heading(
                level = headingMatch.groupValues[1].length,
                text = headingMatch.groupValues[2],
            )
            i++
            continue
        }

        val bulletMatch = Regex("^([-*•])\\s+(.+)$").matchEntire(trimmed)
        if (bulletMatch != null) {
            flushParagraph()
            blocks += MarkdownBlock.BulletItem(indent, "•", bulletMatch.groupValues[2])
            i++
            continue
        }

        val orderedMatch = Regex("^(\\d+\\.)\\s+(.+)$").matchEntire(trimmed)
        if (orderedMatch != null) {
            flushParagraph()
            blocks += MarkdownBlock.BulletItem(indent, orderedMatch.groupValues[1], orderedMatch.groupValues[2])
            i++
            continue
        }

        if (trimmed.startsWith(">")) {
            flushParagraph()
            val quote = mutableListOf<String>()
            while (i < lines.size && lines[i].trimStart().startsWith(">")) {
                quote.add(lines[i++].trimStart().drop(1).trimStart())
            }
            blocks += MarkdownBlock.Quote(quote.joinToString("\n"))
            continue
        }

        paragraphBuffer += line
        i++
    }
    flushParagraph()
    return blocks
}

internal fun parseInlineMarkdown(text: String, colors: BraidColors): AnnotatedString = buildAnnotatedString {
    var i = 0
    while (i < text.length) {
        if (text.startsWith("~~", i)) {
            val end = text.indexOf("~~", i + 2)
            if (end > i + 2) {
                pushStyle(SpanStyle(textDecoration = TextDecoration.LineThrough))
                append(text.substring(i + 2, end))
                pop()
                i = end + 2
                continue
            }
        }
        if (text[i] == '[') {
            val match = markdownLink.matchAt(text, i)
            if (match != null) {
                val (label, url) = match.destructured
                val safe = runCatching {
                    val uri = java.net.URI(url)
                    uri.scheme?.lowercase() in setOf("http", "https") && !uri.host.isNullOrBlank()
                }.getOrDefault(false)
                if (safe) pushLink(LinkAnnotation.Url(url, TextLinkStyles(
                    style = SpanStyle(color = colors.accent, textDecoration = TextDecoration.Underline))))
                append(label)
                if (safe) pop()
                i = match.range.last + 1
                continue
            }
        }
        // Inline code: `...`
        if (text[i] == '`') {
            val end = text.indexOf('`', i + 1)
            if (end > i + 1) {
                pushStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        background = colors.bgSubtle,
                        color = colors.textCode,
                        fontSize = 13.sp,
                    ),
                )
                append(text.substring(i + 1, end))
                pop()
                i = end + 1
                continue
            }
        }
        // Bold: **...**
        if (i + 1 < text.length && text[i] == '*' && text[i + 1] == '*') {
            val end = text.indexOf("**", i + 2)
            if (end > i + 2) {
                pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
                append(text.substring(i + 2, end))
                pop()
                i = end + 2
                continue
            }
        }
        // Italic: *...*
        if (text[i] == '*') {
            val end = text.indexOf('*', i + 1)
            if (end > i + 1) {
                pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
                append(text.substring(i + 1, end))
                pop()
                i = end + 1
                continue
            }
        }
        append(text[i])
        i++
    }
}

private val markdownLink = Regex("""\[([^\]]+)]\(([^\s)]+)\)""")

@Composable
fun CopyButton(text: String) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    var copied by remember { mutableStateOf(false) }
    LaunchedEffect(copied) {
        if (copied) {
            kotlinx.coroutines.delay(1500)
            copied = false
        }
    }
    TextButton(onClick = {
        scope.launch {
            clipboard.setClipEntry(ClipEntry(android.content.ClipData.newPlainText(null, text)))
            copied = true
        }
    }) {
        Text(stringResource(if (copied) R.string.copy_done else R.string.copy_text), fontSize = 12.sp)
    }
}
