-- Instagram automations: a "dm" trigger (someone DMs the account a keyword), alongside
-- comment / live_comment / story_reply / story_mention. The webhook answers it on the
-- messaging door; validation requires at least one keyword.
begin;
alter table public.ig_automations drop constraint if exists ig_automations_trigger_type_check;
alter table public.ig_automations add constraint ig_automations_trigger_type_check
  check (trigger_type in ('comment','live_comment','story_reply','story_mention','dm'));
commit;
