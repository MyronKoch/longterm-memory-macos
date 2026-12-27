-- schema.sql - the whole database for a fresh install, in one file.
--
-- Built by replaying the upstream migrations (02/03 tables and views, then
-- migration_003, 004, 005, 010, 011, 012, the entity-name index from 002, and
-- vocab.sql) on an empty PostgreSQL 17 + pgvector cluster, then pg_dump. It is
-- checked against the running upstream database table by table.
--
-- Apply to an EMPTY database, as its owner:
--   psql -v ON_ERROR_STOP=1 -d longterm_memory -f sql/schema.sql
-- Then create the restricted role the MCP server connects as:
--   psql -v ON_ERROR_STOP=1 -d longterm_memory -f sql/06_create_mcp_role.sql
--
-- Every memory-bearing foreign key is ON DELETE RESTRICT: deleting an entity
-- that still has memories is refused, never cascaded.
--
-- PostgreSQL database dump
--


-- Dumped from database version 17.10 (Homebrew)
-- Dumped by pg_dump version 17.10 (Homebrew)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: uuid-ossp; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS "uuid-ossp" WITH SCHEMA public;


--
-- Name: vector; Type: EXTENSION; Schema: -; Owner: -
--

CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;


--
-- Name: entity_aliases_no_shadow(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.entity_aliases_no_shadow() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM entities WHERE lower(name) = lower(NEW.alias)) THEN
    RAISE EXCEPTION
      'alias "%" shadows an existing entity name - under entity-first resolution it would never fire; merge or tombstone-rename that entity first (merge-entity-forks.ts)',
      NEW.alias;
  END IF;
  RETURN NEW;
END $$;


--
-- Name: set_observation_index(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_observation_index() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.observation_index IS NULL THEN
        SELECT COALESCE(MAX(observation_index), 0) + 1 
        INTO NEW.observation_index
        FROM observations 
        WHERE entity_id = NEW.entity_id;
    END IF;
    RETURN NEW;
END;
$$;


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: observations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.observations (
    id integer NOT NULL,
    entity_id integer,
    observation_text text NOT NULL,
    observation_index integer NOT NULL,
    observation_type character varying(100) DEFAULT 'note'::character varying,
    importance double precision DEFAULT 0.5,
    tags text[] DEFAULT '{}'::text[],
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    source_type character varying(50) DEFAULT 'imported'::character varying,
    embedding public.vector(768),
    content_hash text,
    embedding_model text,
    embedding_dim integer,
    embedded_at timestamp with time zone,
    CONSTRAINT observations_importance_check CHECK (((importance >= (0)::double precision) AND (importance <= (1)::double precision)))
);


--
-- Name: observations_archive; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.observations_archive (
    id integer NOT NULL,
    entity_id integer,
    observation_text text NOT NULL,
    observation_index integer NOT NULL,
    observation_type character varying(100) DEFAULT 'note'::character varying,
    importance double precision DEFAULT 0.5,
    tags text[] DEFAULT '{}'::text[],
    metadata jsonb DEFAULT '{}'::jsonb,
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    source_type character varying(50) DEFAULT 'imported'::character varying,
    embedding public.vector(768),
    archived_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    content_hash text,
    embedding_model text,
    embedding_dim integer,
    embedded_at timestamp without time zone,
    CONSTRAINT observations_archive_importance_check CHECK (((importance >= (0)::double precision) AND (importance <= (1)::double precision)))
);


--
-- Name: all_observations; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.all_observations AS
 SELECT observations.id,
    observations.entity_id,
    observations.observation_text,
    observations.observation_index,
    observations.created_at,
    observations.source_type,
    observations.embedding,
    'active'::text AS storage_location
   FROM public.observations
UNION ALL
 SELECT observations_archive.id,
    observations_archive.entity_id,
    observations_archive.observation_text,
    observations_archive.observation_index,
    observations_archive.created_at,
    observations_archive.source_type,
    observations_archive.embedding,
    'archive'::text AS storage_location
   FROM public.observations_archive;


--
-- Name: entities; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entities (
    id integer NOT NULL,
    name character varying(255) NOT NULL,
    entity_type character varying(100),
    created_at timestamp without time zone DEFAULT CURRENT_TIMESTAMP,
    source_type character varying(50) DEFAULT 'imported'::character varying,
    observation_count integer DEFAULT 0,
    metadata jsonb DEFAULT '{}'::jsonb
);


--
-- Name: entities_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.entities_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: entities_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.entities_id_seq OWNED BY public.entities.id;


--
-- Name: entity_aliases; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.entity_aliases (
    alias text NOT NULL,
    entity_id integer NOT NULL,
    source text DEFAULT 'manual'::text NOT NULL,
    note text,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: observation_reads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.observation_reads (
    id bigint NOT NULL,
    observation_id integer NOT NULL,
    read_at timestamp with time zone DEFAULT now() NOT NULL,
    reader text NOT NULL,
    query text,
    result_rank integer,
    machine text,
    session_id text
);


--
-- Name: observation_reads_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.observation_reads_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: observation_reads_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.observation_reads_id_seq OWNED BY public.observation_reads.id;


--
-- Name: observations_id_seq; Type: SEQUENCE; Schema: public; Owner: -
--

CREATE SEQUENCE public.observations_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


--
-- Name: observations_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: -
--

ALTER SEQUENCE public.observations_id_seq OWNED BY public.observations.id;


--
-- Name: schema_version; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.schema_version (
    version text NOT NULL,
    applied_at timestamp with time zone DEFAULT now() NOT NULL,
    note text
);


--
-- Name: vocab_source; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vocab_source (
    value text NOT NULL,
    description text NOT NULL
);


--
-- Name: vocab_source_legacy_map; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vocab_source_legacy_map (
    legacy text NOT NULL,
    canonical text NOT NULL
);


--
-- Name: vocab_type; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vocab_type (
    value text NOT NULL,
    description text NOT NULL,
    half_life_days integer NOT NULL
);


--
-- Name: vocab_type_legacy_map; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vocab_type_legacy_map (
    legacy text NOT NULL,
    canonical text NOT NULL
);


--
-- Name: entities id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities ALTER COLUMN id SET DEFAULT nextval('public.entities_id_seq'::regclass);


--
-- Name: observation_reads id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.observation_reads ALTER COLUMN id SET DEFAULT nextval('public.observation_reads_id_seq'::regclass);


--
-- Name: observations id; Type: DEFAULT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.observations ALTER COLUMN id SET DEFAULT nextval('public.observations_id_seq'::regclass);


--
-- Data for Name: entities; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.entities (id, name, entity_type, created_at, source_type, observation_count, metadata) FROM stdin;
\.


--
-- Data for Name: entity_aliases; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.entity_aliases (alias, entity_id, source, note, created_at) FROM stdin;
\.


--
-- Data for Name: observation_reads; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.observation_reads (id, observation_id, read_at, reader, query, result_rank, machine, session_id) FROM stdin;
\.


--
-- Data for Name: observations; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.observations (id, entity_id, observation_text, observation_index, observation_type, importance, tags, metadata, created_at, source_type, embedding, content_hash, embedding_model, embedding_dim, embedded_at) FROM stdin;
\.


--
-- Data for Name: observations_archive; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.observations_archive (id, entity_id, observation_text, observation_index, observation_type, importance, tags, metadata, created_at, source_type, embedding, archived_at, content_hash, embedding_model, embedding_dim, embedded_at) FROM stdin;
\.


--
-- Data for Name: schema_version; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.schema_version (version, applied_at, note) FROM stdin;
kit_1	2026-12-27 18:09:17.958962-05	Single fresh-install schema: upstream migrations through migration_012 plus vocab, built 2026-12-27.
\.


--
-- Data for Name: vocab_source; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.vocab_source (value, description) FROM stdin;
capture	automatic session-lifecycle capture (Stop hook, handoffs, compaction)
agent	an agent wrote it deliberately
curated	human-gated promotion (/promote-memory, manual edits)
import	seeded / migrated / externally captured in bulk (incl. chunked, browser, sync)
\.


--
-- Data for Name: vocab_source_legacy_map; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.vocab_source_legacy_map (legacy, canonical) FROM stdin;
\.


--
-- Data for Name: vocab_type; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.vocab_type (value, description, half_life_days) FROM stdin;
decision	a choice made, and why	180
bugfix	a defect and its resolution (ideally a PR#)	60
insight	a learned fact / pattern / lesson / preference	60
milestone	something shipped (feature, release, achievement)	30
status	session outcome / current state / pending work	21
reference	pointer to an external resource or file location	365
warning	a gotcha / caveat / critical hazard	180
context	a durable fact ABOUT an entity (person, org, project)	365
\.


--
-- Data for Name: vocab_type_legacy_map; Type: TABLE DATA; Schema: public; Owner: -
--

COPY public.vocab_type_legacy_map (legacy, canonical) FROM stdin;
\.


--
-- Name: entities_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.entities_id_seq', 1, false);


--
-- Name: observation_reads_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.observation_reads_id_seq', 1, false);


--
-- Name: observations_id_seq; Type: SEQUENCE SET; Schema: public; Owner: -
--

SELECT pg_catalog.setval('public.observations_id_seq', 1, false);


--
-- Name: entities entities_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities
    ADD CONSTRAINT entities_name_key UNIQUE (name);


--
-- Name: entities entities_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entities
    ADD CONSTRAINT entities_pkey PRIMARY KEY (id);


--
-- Name: observation_reads observation_reads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.observation_reads
    ADD CONSTRAINT observation_reads_pkey PRIMARY KEY (id);


--
-- Name: observations_archive observations_archive_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.observations_archive
    ADD CONSTRAINT observations_archive_pkey PRIMARY KEY (id);


--
-- Name: observations observations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.observations
    ADD CONSTRAINT observations_pkey PRIMARY KEY (id);


--
-- Name: schema_version schema_version_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.schema_version
    ADD CONSTRAINT schema_version_pkey PRIMARY KEY (version);


--
-- Name: vocab_source_legacy_map vocab_source_legacy_map_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vocab_source_legacy_map
    ADD CONSTRAINT vocab_source_legacy_map_pkey PRIMARY KEY (legacy);


--
-- Name: vocab_source vocab_source_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vocab_source
    ADD CONSTRAINT vocab_source_pkey PRIMARY KEY (value);


--
-- Name: vocab_type_legacy_map vocab_type_legacy_map_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vocab_type_legacy_map
    ADD CONSTRAINT vocab_type_legacy_map_pkey PRIMARY KEY (legacy);


--
-- Name: vocab_type vocab_type_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vocab_type
    ADD CONSTRAINT vocab_type_pkey PRIMARY KEY (value);


--
-- Name: entities_name_lower_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX entities_name_lower_unique ON public.entities USING btree (lower((name)::text));


--
-- Name: entity_aliases_alias_lower_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX entity_aliases_alias_lower_unique ON public.entity_aliases USING btree (lower(alias));


--
-- Name: entity_aliases_entity_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX entity_aliases_entity_id_idx ON public.entity_aliases USING btree (entity_id);


--
-- Name: idx_entities_name; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_entities_name ON public.entities USING btree (name);


--
-- Name: idx_entities_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_entities_type ON public.entities USING btree (entity_type);


--
-- Name: idx_observations_archive_archived_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_archive_archived_at ON public.observations_archive USING btree (archived_at DESC);


--
-- Name: idx_observations_archive_entity_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_archive_entity_id ON public.observations_archive USING btree (entity_id);


--
-- Name: idx_observations_archive_metadata; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_archive_metadata ON public.observations_archive USING gin (metadata);


--
-- Name: idx_observations_archive_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_archive_tags ON public.observations_archive USING gin (tags);


--
-- Name: idx_observations_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_created_at ON public.observations USING btree (created_at DESC);


--
-- Name: idx_observations_entity_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_entity_id ON public.observations USING btree (entity_id);


--
-- Name: idx_observations_importance; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_importance ON public.observations USING btree (importance DESC);


--
-- Name: idx_observations_metadata; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_metadata ON public.observations USING gin (metadata);


--
-- Name: idx_observations_metadata_url; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_metadata_url ON public.observations USING btree (lower((metadata ->> 'url'::text)));


--
-- Name: idx_observations_source_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_source_type ON public.observations USING btree (source_type);


--
-- Name: idx_observations_tags; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_tags ON public.observations USING gin (tags);


--
-- Name: idx_observations_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_observations_type ON public.observations USING btree (observation_type);


--
-- Name: observation_reads_observation_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observation_reads_observation_id_idx ON public.observation_reads USING btree (observation_id);


--
-- Name: observation_reads_read_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observation_reads_read_at_idx ON public.observation_reads USING btree (read_at DESC);


--
-- Name: observation_reads_reader_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observation_reads_reader_idx ON public.observation_reads USING btree (reader);


--
-- Name: observation_reads_session_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observation_reads_session_id_idx ON public.observation_reads USING btree (session_id) WHERE (session_id IS NOT NULL);


--
-- Name: observations_archive_embedding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observations_archive_embedding_idx ON public.observations_archive USING ivfflat (embedding public.vector_cosine_ops) WITH (lists='100');


--
-- Name: observations_content_hash_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observations_content_hash_idx ON public.observations USING btree (content_hash);


--
-- Name: observations_content_hash_unique; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX observations_content_hash_unique ON public.observations USING btree (content_hash) WHERE (content_hash IS NOT NULL);


--
-- Name: observations_embedding_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observations_embedding_idx ON public.observations USING ivfflat (embedding public.vector_cosine_ops) WITH (lists='100');


--
-- Name: observations_embedding_model_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX observations_embedding_model_idx ON public.observations USING btree (embedding_model);


--
-- Name: observations auto_set_observation_index; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER auto_set_observation_index BEFORE INSERT ON public.observations FOR EACH ROW EXECUTE FUNCTION public.set_observation_index();


--
-- Name: entity_aliases entity_aliases_no_shadow_trg; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER entity_aliases_no_shadow_trg BEFORE INSERT OR UPDATE ON public.entity_aliases FOR EACH ROW EXECUTE FUNCTION public.entity_aliases_no_shadow();


--
-- Name: entity_aliases entity_aliases_entity_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.entity_aliases
    ADD CONSTRAINT entity_aliases_entity_id_fkey FOREIGN KEY (entity_id) REFERENCES public.entities(id) ON DELETE RESTRICT;


--
-- Name: observations observations_entity_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.observations
    ADD CONSTRAINT observations_entity_id_fkey FOREIGN KEY (entity_id) REFERENCES public.entities(id) ON DELETE RESTRICT;


--
-- Name: vocab_source_legacy_map vocab_source_legacy_map_canonical_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vocab_source_legacy_map
    ADD CONSTRAINT vocab_source_legacy_map_canonical_fkey FOREIGN KEY (canonical) REFERENCES public.vocab_source(value);


--
-- Name: vocab_type_legacy_map vocab_type_legacy_map_canonical_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vocab_type_legacy_map
    ADD CONSTRAINT vocab_type_legacy_map_canonical_fkey FOREIGN KEY (canonical) REFERENCES public.vocab_type(value);


--
-- PostgreSQL database dump complete
--


