export const teamProjectionMigration = `
CREATE TABLE teams (
  generation INTEGER NOT NULL,
  run_id TEXT NOT NULL,
  team_json TEXT NOT NULL CHECK(json_valid(team_json)),
  PRIMARY KEY(generation, run_id),
  FOREIGN KEY(generation, run_id) REFERENCES runs(generation, run_id)
) STRICT;
`;
