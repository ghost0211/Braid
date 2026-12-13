package com.braid.android.ui.components

import com.braid.android.ui.theme.DarkBraidColors
import org.junit.Assert.*
import org.junit.Test

class MarkdownTextTest {
    @Test
    fun blocks() {
        val headings = (1..6).joinToString("\n") { "#".repeat(it) + " Title" }
        val blocks = parseMarkdownBlocks(headings + "\n---\n  - nested\n> one\n> two\n|x|y|\n|---|:---:|\n|a|b|\n```kt\ncode\n```")
        assertEquals((1..6).toList(), blocks.filterIsInstance<MarkdownBlock.Heading>().map { it.level })
        assertEquals(MarkdownBlock.Rule, blocks[6])
        assertEquals(2, (blocks[7] as MarkdownBlock.BulletItem).indent)
        assertEquals(MarkdownBlock.Quote("one\ntwo"), blocks[8])
        assertEquals(listOf("a", "b"), (blocks[9] as MarkdownBlock.Table).rows.last())
        assertEquals(MarkdownBlock.CodeFence("kt", "code"), blocks[10])
    }

    @Test
    fun inline() {
        val text = parseInlineMarkdown("~~old~~ [ok](https://example.org) [no](javascript:bad) [file](file:///tmp)", DarkBraidColors)
        assertEquals("old ok no file", text.text)
        assertEquals(1, text.getLinkAnnotations(0, text.length).size)
        assertEquals(androidx.compose.ui.text.style.TextDecoration.LineThrough, text.spanStyles.first().item.textDecoration)
    }
}
