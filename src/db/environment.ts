/**
 * Which environment a database belongs to, and who may use it.
 *
 * Each database is tagged once by its owner, in Neon's SQL editor (`neondb` = the database name
 * at the end of the connection string):
 *
 *   test database:        ALTER DATABASE neondb SET quickchess.environment = 'test';
 *   production database:  ALTER DATABASE neondb SET quickchess.environment = 'production';
 *
 * The tag is a database setting: every new connection sees it, through
 * `current_setting('quickchess.environment', true)` (null when the database has no tag).
 *
 *   APP_ENV=development  (a developer's computer)  only a database tagged 'test'
 *   APP_ENV=production   (EC2)                     any database except one tagged 'test'
 *   test-data cleanup    (npm run db:cleanup-test) only a database tagged 'test'
 *
 * So a developer can't reach production by pasting the wrong string, production can't run on
 * the test data, and the cleanup can't delete production rows.
 */

/** The database setting that holds the tag. */
export const DATABASE_ENVIRONMENT_SETTING = 'quickchess.environment';

/** The tag on the shared test database. */
export const TEST_DATABASE_TAG = 'test';

/** Who wants to use the database. */
export type DatabaseUse = 'development' | 'production' | 'test-cleanup';

/**
 * Why this database must not be used for `use`, or undefined if it may.
 * `tag`: the database's tag, null (or empty) when it has none.
 */
export function databaseEnvironmentProblem(
  use: DatabaseUse,
  tag: string | null,
): string | undefined {
  const isTest = tag === TEST_DATABASE_TAG;
  const found = tag ? `tagged '${tag}'` : 'with no environment tag';
  const howToTag =
    `(Database owner: tag the test database once, in Neon's SQL editor: ` +
    `ALTER DATABASE <name> SET ${DATABASE_ENVIRONMENT_SETTING} = '${TEST_DATABASE_TAG}';)`;

  switch (use) {
    case 'development':
      return isTest
        ? undefined
        : `APP_ENV=development only runs on the TEST database, but DATABASE_URL points at a ` +
            `database ${found}. Put the test database's connection string in .env. ${howToTag}`;
    case 'production':
      return isTest
        ? `APP_ENV=production, but DATABASE_URL points at the TEST database. Use the ` +
            `production connection string.`
        : undefined;
    case 'test-cleanup':
      return isTest
        ? undefined
        : `The cleanup only runs on the TEST database, but TEST_DATABASE_URL points at a ` +
            `database ${found}. Nothing was deleted. ${howToTag}`;
  }
}
