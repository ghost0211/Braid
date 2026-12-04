ALTER TABLE tasks ADD COLUMN last_activity TEXT;

CREATE TABLE search_documents (
    id INTEGER PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    entry TEXT NOT NULL,
    seq INTEGER,
    text TEXT NOT NULL,
    UNIQUE (task_id, entry)
);

CREATE VIEW search_title_documents AS SELECT id, text FROM search_documents WHERE seq IS NULL;
CREATE VIEW search_message_documents AS SELECT id, text FROM search_documents WHERE seq IS NOT NULL;

CREATE VIRTUAL TABLE search_titles USING fts5(
    text, content='search_title_documents', content_rowid='id', tokenize='trigram'
);
CREATE VIRTUAL TABLE search_messages USING fts5(
    text, content='search_message_documents', content_rowid='id', tokenize='trigram'
);

CREATE TRIGGER search_documents_insert AFTER INSERT ON search_documents BEGIN
    INSERT INTO search_titles(rowid, text) SELECT new.id, new.text WHERE new.seq IS NULL;
    INSERT INTO search_messages(rowid, text) SELECT new.id, new.text WHERE new.seq IS NOT NULL;
END;

CREATE TRIGGER search_documents_update AFTER UPDATE OF text ON search_documents BEGIN
    INSERT INTO search_titles(search_titles, rowid, text) SELECT 'delete', old.id, old.text WHERE old.seq IS NULL;
    INSERT INTO search_messages(search_messages, rowid, text) SELECT 'delete', old.id, old.text WHERE old.seq IS NOT NULL;
    INSERT INTO search_titles(rowid, text) SELECT new.id, new.text WHERE new.seq IS NULL;
    INSERT INTO search_messages(rowid, text) SELECT new.id, new.text WHERE new.seq IS NOT NULL;
END;

CREATE TRIGGER search_documents_delete AFTER DELETE ON search_documents BEGIN
    INSERT INTO search_titles(search_titles, rowid, text) SELECT 'delete', old.id, old.text WHERE old.seq IS NULL;
    INSERT INTO search_messages(search_messages, rowid, text) SELECT 'delete', old.id, old.text WHERE old.seq IS NOT NULL;
END;

CREATE TRIGGER search_tasks_insert AFTER INSERT ON tasks BEGIN
    INSERT INTO search_documents(task_id, entry, text) VALUES (new.id, 'title', new.title);
END;

CREATE TRIGGER search_tasks_rename AFTER UPDATE OF title ON tasks
WHEN old.title <> new.title BEGIN
    UPDATE search_documents SET text = new.title WHERE task_id = new.id AND entry = 'title';
END;

INSERT INTO search_documents(task_id, entry, text) SELECT id, 'title', title FROM tasks;
