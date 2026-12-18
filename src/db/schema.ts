import { relations } from 'drizzle-orm';
import {
  bigint,
  customType,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
});

export const users = pgTable('users', {
  id: serial('id').primaryKey(),
  uid: text('uid').notNull().unique(),
  email: text('email').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const games = pgTable('games', {
  id: text('id').primaryKey(),
  userUid: text('user_uid')
    .notNull()
    .references(() => users.uid, { onDelete: 'cascade' }),
  name: text('name').notNull(),
  vendor: text('vendor').notNull(),
  version: text('version').notNull(),
  mainClass: text('main_class').notNull(),
  fileName: text('file_name').notNull(),
  fileSize: integer('file_size').notNull(),
  iconDataUrl: text('icon_data_url'),
  uploadedAt: bigint('uploaded_at', { mode: 'number' }).notNull(),
  classCount: integer('class_count').notNull(),
  midletsJson: text('midlets_json').notNull(),
  jarData: bytea('jar_data').notNull(),
  createdAt: timestamp('created_at').defaultNow(),
});

export const emulatorSessions = pgTable('emulator_sessions', {
  sessionId: text('session_id').primaryKey(),
  userUid: text('user_uid')
    .notNull()
    .references(() => users.uid, { onDelete: 'cascade' }),
  gameId: text('game_id').notNull(),
  gameName: text('game_name').notNull(),
  sessionName: text('session_name'),
  jarData: bytea('jar_data').notNull(),
  startedAt: bigint('started_at', { mode: 'number' }).notNull(),
  accumulatedRunMs: bigint('accumulated_run_ms', { mode: 'number' }).notNull().default(0),
  activeRunStartedAt: bigint('active_run_started_at', { mode: 'number' }),
  status: text('status').notNull().default('stopped'),
  lastErrorLog: text('last_error_log'),
  ownerInstanceId: text('owner_instance_id'),
  stoppedAlertSentAt: bigint('stopped_alert_sent_at', { mode: 'number' }),
  updatedAt: timestamp('updated_at').defaultNow(),
});

export const rmsFiles = pgTable(
  'rms_files',
  {
    id: serial('id').primaryKey(),
    sessionId: text('session_id')
      .notNull()
      .references(() => emulatorSessions.sessionId, { onDelete: 'cascade' }),
    relativePath: text('relative_path').notNull(),
    content: bytea('content').notNull(),
    updatedAt: bigint('updated_at', { mode: 'number' }).notNull(),
  },
  (table) => [uniqueIndex('rms_files_session_path_idx').on(table.sessionId, table.relativePath)]
);

export const usersRelations = relations(users, ({ many }) => ({
  games: many(games),
  sessions: many(emulatorSessions),
}));

export const gamesRelations = relations(games, ({ one }) => ({
  owner: one(users, {
    fields: [games.userUid],
    references: [users.uid],
  }),
}));

export const emulatorSessionsRelations = relations(emulatorSessions, ({ one, many }) => ({
  owner: one(users, {
    fields: [emulatorSessions.userUid],
    references: [users.uid],
  }),
  rmsFiles: many(rmsFiles),
}));

export const rmsFilesRelations = relations(rmsFiles, ({ one }) => ({
  session: one(emulatorSessions, {
    fields: [rmsFiles.sessionId],
    references: [emulatorSessions.sessionId],
  }),
}));
