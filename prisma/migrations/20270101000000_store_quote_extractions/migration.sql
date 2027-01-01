BEGIN;

ALTER TABLE quote_versions
  ADD COLUMN extraction_fingerprint VARCHAR(64);

CREATE TYPE quote_fact_evidence AS ENUM ('supported', 'ambiguous', 'conflicting');

CREATE TABLE document_blocks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_version_id UUID NOT NULL REFERENCES quote_versions(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  position INTEGER NOT NULL CHECK (position > 0),
  block_type TEXT NOT NULL CHECK (block_type IN ('heading', 'paragraph', 'table')),
  content JSONB NOT NULL CHECK (jsonb_typeof(content) = 'object'),
  source_locator JSONB NOT NULL CHECK (jsonb_typeof(source_locator) = 'object'),
  CONSTRAINT document_blocks_quote_version_id_generation_position_key
    UNIQUE (quote_version_id, generation, position),
  CONSTRAINT document_blocks_id_quote_version_id_generation_key
    UNIQUE (id, quote_version_id, generation)
);

CREATE TABLE line_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_version_id UUID NOT NULL REFERENCES quote_versions(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  document_block_id UUID NOT NULL,
  row_number INTEGER NOT NULL CHECK (row_number > 0),
  model_name TEXT NOT NULL CHECK (btrim(model_name) <> ''),
  source_locator JSONB NOT NULL CHECK (jsonb_typeof(source_locator) = 'object'),
  CONSTRAINT line_items_document_block_id_quote_version_id_generation_fkey
    FOREIGN KEY (document_block_id, quote_version_id, generation)
    REFERENCES document_blocks(id, quote_version_id, generation) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT line_items_document_block_id_row_number_key UNIQUE (document_block_id, row_number),
  CONSTRAINT line_items_id_quote_version_id_generation_key UNIQUE (id, quote_version_id, generation)
);

CREATE INDEX line_items_quote_version_id_generation_idx
  ON line_items (quote_version_id, generation);

CREATE TABLE quote_facts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  quote_version_id UUID NOT NULL REFERENCES quote_versions(id) ON DELETE RESTRICT ON UPDATE CASCADE,
  generation INTEGER NOT NULL CHECK (generation > 0),
  document_block_id UUID NOT NULL,
  line_item_id UUID,
  field TEXT NOT NULL CHECK (btrim(field) <> ''),
  raw_text TEXT NOT NULL CHECK (btrim(raw_text) <> ''),
  normalized_value JSONB CHECK (jsonb_typeof(normalized_value) IN ('string', 'number', 'boolean')),
  unit TEXT,
  currency VARCHAR(3) CHECK (currency ~ '^[A-Z]{3}$'),
  evidence_status quote_fact_evidence NOT NULL,
  source_locator JSONB NOT NULL CHECK (jsonb_typeof(source_locator) = 'object'),
  CONSTRAINT quote_facts_evidence_value_check CHECK (
    (evidence_status = 'ambiguous' AND normalized_value IS NULL)
    OR (evidence_status IN ('supported', 'conflicting') AND normalized_value IS NOT NULL)
  ),
  CONSTRAINT quote_facts_document_block_id_quote_version_id_generation_fkey
    FOREIGN KEY (document_block_id, quote_version_id, generation)
    REFERENCES document_blocks(id, quote_version_id, generation) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT quote_facts_line_item_id_quote_version_id_generation_fkey
    FOREIGN KEY (line_item_id, quote_version_id, generation)
    REFERENCES line_items(id, quote_version_id, generation) ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX quote_facts_version_item_field_idx
  ON quote_facts (quote_version_id, generation, line_item_id, field);

CREATE INDEX quote_facts_document_block_id_idx
  ON quote_facts (document_block_id);

COMMIT;
