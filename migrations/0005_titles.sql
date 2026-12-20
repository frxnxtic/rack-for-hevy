-- Display names for the UI: the feed shows routine titles, "My gym" shows exercise titles per equipment.
ALTER TABLE managed_routines ADD COLUMN title TEXT;
ALTER TABLE exercise_equipment ADD COLUMN title TEXT;
