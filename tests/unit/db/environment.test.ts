import { describe, expect, it } from '@jest/globals';
import { databaseEnvironmentProblem } from '../../../src/db/environment.js';

describe('databaseEnvironmentProblem', () => {
  describe('development (a developer on the shared test database)', () => {
    it('accepts the database tagged test', () => {
      expect(databaseEnvironmentProblem('development', 'test')).toBeUndefined();
    });

    it.each([
      ['production', "tagged 'production'"],
      [null, 'with no environment tag'],
      ['staging', "tagged 'staging'"],
    ])('refuses a database tagged %j, saying what it found and how to fix it', (tag, found) => {
      const problem = databaseEnvironmentProblem('development', tag);

      expect(problem).toContain('APP_ENV=development only runs on the TEST database');
      expect(problem).toContain(found);
      expect(problem).toContain("SET quickchess.environment = 'test'");
    });
  });

  describe('production (EC2)', () => {
    it.each(['production', null])('accepts a database tagged %j', (tag) => {
      expect(databaseEnvironmentProblem('production', tag)).toBeUndefined();
    });

    it('refuses the test database', () => {
      expect(databaseEnvironmentProblem('production', 'test')).toContain('TEST database');
    });
  });

  describe('test-data cleanup', () => {
    it('runs only on the database tagged test', () => {
      expect(databaseEnvironmentProblem('test-cleanup', 'test')).toBeUndefined();
    });

    it.each(['production', null])('refuses a database tagged %j: nothing deleted', (tag) => {
      expect(databaseEnvironmentProblem('test-cleanup', tag)).toContain('Nothing was deleted');
    });
  });
});
