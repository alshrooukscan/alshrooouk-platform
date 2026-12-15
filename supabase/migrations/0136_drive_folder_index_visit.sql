-- Visit folders could never be recorded: the check below did not list 'visit',
-- so ensureVisitFolder's insert failed silently and every upload looked the
-- visit folder up again by name. A report upload sends dozens of files at once,
-- those lookups raced, and Drive got duplicate Visit_... folders with the
-- report in one copy and the raw data in another (Reham Osama, 13 Dec 2026).
ALTER TABLE public.drive_folder_index DROP CONSTRAINT drive_folder_index_entity_type_check;
ALTER TABLE public.drive_folder_index ADD CONSTRAINT drive_folder_index_entity_type_check
  CHECK (entity_type = ANY (ARRAY['patient','doctor','employee_documents','client','report','visit']));
