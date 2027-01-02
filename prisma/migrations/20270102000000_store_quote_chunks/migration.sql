BEGIN;

CREATE TYPE chunk_index_status AS ENUM ('pending', 'indexed', 'obsolete');

CREATE TABLE chunk_records (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    quote_version_id UUID NOT NULL,
    generation INTEGER NOT NULL CHECK (generation > 0),
    block_position INTEGER NOT NULL CHECK (block_position > 0),
    row_number INTEGER NOT NULL,
    chunk_type TEXT NOT NULL,
    text TEXT NOT NULL CHECK (length(text) > 0),
    content_hash VARCHAR(64) NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    source_locators JSONB NOT NULL CHECK (
        CASE WHEN jsonb_typeof(source_locators) = 'array' THEN jsonb_array_length(source_locators) > 0 ELSE FALSE END
    ),
    index_status chunk_index_status NOT NULL DEFAULT 'pending',
    CONSTRAINT chunk_records_quote_version_id_fkey
        FOREIGN KEY (quote_version_id) REFERENCES quote_versions(id) ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT chunk_records_scope_source_key UNIQUE (quote_version_id, generation, block_position, row_number),
    CONSTRAINT chunk_records_source_kind_check CHECK (
        (chunk_type = 'paragraph' AND row_number = 0) OR (chunk_type = 'product_row' AND row_number > 0)
    )
);

CREATE INDEX chunk_records_scope_status_idx ON chunk_records(quote_version_id, generation, index_status);

COMMIT;
