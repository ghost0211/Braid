package com.braid.android.ui.components

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.*
import androidx.compose.ui.unit.dp
import com.braid.android.R
import com.braid.android.data.protocol.QuestionAnswer
import com.braid.android.domain.TranscriptItem
import com.braid.android.ui.theme.BraidTheme

private data class Draft(val ids: Set<String> = emptySet(), val other: Boolean = false, val text: String = "")

@Composable
fun QuestionCard(
    card: TranscriptItem.QuestionCard,
    busy: Boolean,
    submit: (List<QuestionAnswer>, Boolean) -> Unit,
) {
    val colors = BraidTheme.colors
    if (card.dismissed) {
        Text(stringResource(R.string.question_skipped), color = colors.textTertiary)
        return
    }
    // Never save secret fields into the activity instance state.
    val drafts = remember(card.requestId, card.isPending) { mutableStateMapOf<String, Draft>() }
    Surface(color = colors.bgPanel, shape = MaterialTheme.shapes.medium) {
        Column(Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (!card.isPending) Text(stringResource(R.string.question_answered), color = colors.statusDone)
            card.title?.let { Text(it, style = MaterialTheme.typography.titleMedium, color = colors.textPrimary) }
            for (q in card.questions) {
                q.header?.let { Text(it, color = colors.accent) }
                Text(q.prompt, color = colors.textPrimary)
                if (!card.isPending) {
                    val a = card.resolvedAnswers?.find { it.questionId == q.id }
                    val labels = a?.selectedLabels.orEmpty().ifEmpty {
                        q.options.filter { it.id in a?.selectedOptionIds.orEmpty() }.map { it.label }
                    }
                    Text(if (q.isSecret) "••••••" else (labels + listOfNotNull(a?.customText)).joinToString(" · "),
                        color = colors.textSecondary)
                    continue
                }
                val d = drafts[q.id] ?: Draft()
                for (o in q.options) {
                    val label = if (o.recommended) o.label + " · " + stringResource(R.string.question_recommended) else o.label
                    Choice(label, o.description, q.multiSelect, o.id in d.ids, !busy) { checked ->
                        drafts[q.id] = if (!q.multiSelect) Draft(setOf(o.id))
                        else d.copy(ids = if (checked) d.ids + o.id else d.ids - o.id)
                    }
                }
                if (q.allowOther && q.options.isNotEmpty()) {
                    Choice(stringResource(R.string.question_other), null, q.multiSelect, d.other, !busy) {
                        drafts[q.id] = d.copy(other = it, ids = if (q.multiSelect) d.ids else emptySet())
                    }
                }
                if (q.options.isEmpty() || d.other) {
                    OutlinedTextField(d.text, { drafts[q.id] = d.copy(text = it) }, Modifier.fillMaxWidth(),
                        enabled = !busy, singleLine = q.isSecret,
                        keyboardOptions = KeyboardOptions(keyboardType = if (q.isSecret) KeyboardType.Password else KeyboardType.Text),
                        visualTransformation = if (q.isSecret) PasswordVisualTransformation() else VisualTransformation.None)
                }
            }
            if (card.isPending) {
                val answers = card.questions.mapNotNull { q ->
                    val d = drafts[q.id] ?: return@mapNotNull null
                    val custom = if (d.other || q.options.isEmpty()) {
                        d.text.takeIf { it.isNotBlank() } ?: return@mapNotNull null
                    } else null
                    if (d.ids.isEmpty() && custom == null) return@mapNotNull null
                    QuestionAnswer(q.id, d.ids.toList(), d.ids.map { id -> q.options.first { it.id == id }.label }, custom)
                }
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Button({ submit(answers, false) }, enabled = !busy && answers.isNotEmpty() && answers.size == card.questions.size) {
                        if (busy) CircularProgressIndicator(Modifier.size(16.dp))
                        else Text(stringResource(R.string.question_submit))
                    }
                    TextButton({ submit(emptyList(), true) }, enabled = !busy) { Text(stringResource(R.string.question_skip)) }
                }
            }
        }
    }
}

@Composable
private fun Choice(label: String, hint: String?, multi: Boolean, selected: Boolean, enabled: Boolean, toggle: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().toggleable(selected, enabled = enabled, onValueChange = toggle).heightIn(min = 44.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        if (multi) Checkbox(selected, null, enabled = enabled) else RadioButton(selected, null, enabled = enabled)
        Column {
            Text(label, color = BraidTheme.colors.textPrimary)
            hint?.let { Text(it, color = BraidTheme.colors.textSecondary, style = MaterialTheme.typography.bodySmall) }
        }
    }
}
