ALTER TABLE invoices
  ADD COLUMN IF NOT EXISTS source_filename TEXT,
  ADD COLUMN IF NOT EXISTS source_mime_type TEXT;
