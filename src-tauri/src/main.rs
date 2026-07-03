use rusqlite::{params, Connection, Transaction};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::{fs, sync::Mutex};
use tauri::{Manager, State};

const TABLES: [&str; 11] = [
    "platform_accounts",
    "email_accounts",
    "opportunities",
    "conversations",
    "messages",
    "reminders",
    "resume_profiles",
    "resume_versions",
    "draft_replies",
    "quick_reply_templates",
    "llm_settings",
];

struct Database(Mutex<Connection>);

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct AppState {
    platform_accounts: Vec<serde_json::Value>,
    email_accounts: Vec<serde_json::Value>,
    opportunities: Vec<serde_json::Value>,
    conversations: Vec<serde_json::Value>,
    messages: Vec<serde_json::Value>,
    reminders: Vec<serde_json::Value>,
    resume_profiles: Vec<serde_json::Value>,
    resume_versions: Vec<serde_json::Value>,
    draft_replies: Vec<serde_json::Value>,
    quick_reply_templates: Vec<serde_json::Value>,
    llm_settings: serde_json::Value,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct NormalizedBatch {
    opportunities: Vec<serde_json::Value>,
    conversations: Vec<serde_json::Value>,
    messages: Vec<serde_json::Value>,
    reminders: Vec<serde_json::Value>,
}

#[tauri::command]
fn load_app_state(database: State<Database>) -> Result<AppState, String> {
    let connection = database.0.lock().map_err(|error| error.to_string())?;
    load_state(&connection)
}

#[tauri::command]
fn save_app_state(database: State<Database>, state: AppState) -> Result<(), String> {
    let mut connection = database.0.lock().map_err(|error| error.to_string())?;
    let transaction = connection.transaction().map_err(|error| error.to_string())?;

    replace_table(&transaction, "platform_accounts", &state.platform_accounts)?;
    replace_table(&transaction, "email_accounts", &state.email_accounts)?;
    replace_table(&transaction, "opportunities", &state.opportunities)?;
    replace_table(&transaction, "conversations", &state.conversations)?;
    replace_table(&transaction, "messages", &state.messages)?;
    replace_table(&transaction, "reminders", &state.reminders)?;
    replace_table(&transaction, "resume_profiles", &state.resume_profiles)?;
    replace_table(&transaction, "resume_versions", &state.resume_versions)?;
    replace_table(&transaction, "draft_replies", &state.draft_replies)?;
    replace_table(&transaction, "quick_reply_templates", &state.quick_reply_templates)?;
    replace_table(&transaction, "llm_settings", &[with_default_id(state.llm_settings)])?;

    transaction.commit().map_err(|error| error.to_string())
}

#[tauri::command]
fn import_batch(database: State<Database>, batch: NormalizedBatch) -> Result<AppState, String> {
    let mut connection = database.0.lock().map_err(|error| error.to_string())?;
    let transaction = connection.transaction().map_err(|error| error.to_string())?;

    upsert_table(&transaction, "opportunities", &batch.opportunities)?;
    upsert_table(&transaction, "conversations", &batch.conversations)?;
    upsert_table(&transaction, "messages", &batch.messages)?;
    upsert_table(&transaction, "reminders", &batch.reminders)?;

    transaction.commit().map_err(|error| error.to_string())?;
    load_state(&connection)
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .map_err(|error| format!("failed to resolve app data directory: {error}"))?;
            fs::create_dir_all(&data_dir)
                .map_err(|error| format!("failed to create app data directory: {error}"))?;
            let database_path = data_dir.join("job_hub.sqlite3");
            let connection = Connection::open(database_path)
                .map_err(|error| format!("failed to open sqlite database: {error}"))?;
            initialize_database(&connection)
                .map_err(|error| format!("failed to initialize sqlite database: {error}"))?;
            app.manage(Database(Mutex::new(connection)));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            load_app_state,
            save_app_state,
            import_batch
        ])
        .run(tauri::generate_context!())
        .expect("error while running Job Hub Agent");
}

fn initialize_database(connection: &Connection) -> Result<(), rusqlite::Error> {
    for table in TABLES {
        connection.execute(
            &format!(
                "CREATE TABLE IF NOT EXISTS {table} (
                    id TEXT PRIMARY KEY NOT NULL,
                    data TEXT NOT NULL,
                    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
                )"
            ),
            [],
        )?;
    }
    Ok(())
}

fn load_state(connection: &Connection) -> Result<AppState, String> {
    Ok(AppState {
        platform_accounts: read_table(connection, "platform_accounts")?,
        email_accounts: read_table(connection, "email_accounts")?,
        opportunities: read_table(connection, "opportunities")?,
        conversations: read_table(connection, "conversations")?,
        messages: read_table(connection, "messages")?,
        reminders: read_table(connection, "reminders")?,
        resume_profiles: read_table(connection, "resume_profiles")?,
        resume_versions: read_table(connection, "resume_versions")?,
        draft_replies: read_table(connection, "draft_replies")?,
        quick_reply_templates: read_table(connection, "quick_reply_templates")?,
        llm_settings: read_table::<serde_json::Value>(connection, "llm_settings")?
            .into_iter()
            .next()
            .unwrap_or_else(default_llm_settings),
    })
}

fn default_llm_settings() -> serde_json::Value {
    serde_json::json!({
        "id": "default",
        "enabled": false,
        "providerName": "OpenAI Compatible",
        "baseUrl": "https://api.openai.com/v1",
        "apiKey": "",
        "model": "gpt-4o-mini",
        "temperature": 0.4
    })
}

fn with_default_id(mut value: serde_json::Value) -> serde_json::Value {
    if let Some(object) = value.as_object_mut() {
        object
            .entry("id".to_string())
            .or_insert_with(|| serde_json::Value::String("default".to_string()));
    }
    value
}

fn read_table<T: DeserializeOwned>(connection: &Connection, table: &str) -> Result<Vec<T>, String> {
    let mut statement = connection
        .prepare(&format!("SELECT data FROM {table} ORDER BY updated_at ASC"))
        .map_err(|error| error.to_string())?;
    let rows = statement
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|error| error.to_string())?;

    let mut items = Vec::new();
    for row in rows {
        let data = row.map_err(|error| error.to_string())?;
        let item = serde_json::from_str(&data).map_err(|error| error.to_string())?;
        items.push(item);
    }
    Ok(items)
}

fn replace_table<T: Serialize>(
    transaction: &Transaction,
    table: &str,
    items: &[T],
) -> Result<(), String> {
    transaction
        .execute(&format!("DELETE FROM {table}"), [])
        .map_err(|error| error.to_string())?;
    upsert_table(transaction, table, items)
}

fn upsert_table<T: Serialize>(
    transaction: &Transaction,
    table: &str,
    items: &[T],
) -> Result<(), String> {
    for item in items {
        let value = serde_json::to_value(item).map_err(|error| error.to_string())?;
        let id = value
            .get("id")
            .and_then(|id| id.as_str())
            .ok_or_else(|| format!("item for {table} is missing id"))?;
        let data = serde_json::to_string(&value).map_err(|error| error.to_string())?;
        transaction
            .execute(
                &format!(
                    "INSERT INTO {table} (id, data, updated_at)
                     VALUES (?1, ?2, datetime('now'))
                     ON CONFLICT(id) DO UPDATE SET
                       data = excluded.data,
                       updated_at = datetime('now')"
                ),
                params![id, data],
            )
            .map_err(|error| error.to_string())?;
    }
    Ok(())
}
