-- Let a user edit a comment they wrote, and record that they did.
--
-- The comments table has only created_at — there was no update path at all.
-- socialService had addComment and deleteComment and nothing in between, so
-- a typo meant deleting the comment and losing its replies and likes with
-- it (comment_likes and child comments both key off the comment id).
--
-- edited_at is NULL for a comment that has never been edited, which is
-- every one of the 335 rows that exist today. The UI shows an "edited"
-- marker only when it is non-null, so no backfill is needed and no existing
-- comment is retroactively labelled.
--
-- WHY RECORD IT AT ALL: these threads sit under picks, parlays, props and
-- posts, and people reply to each other in them. A comment that can be
-- rewritten silently after it has been replied to is a way to make someone
-- else's reply look like it answered something it never did. The marker is
-- the honest minimum. It is deliberately NOT a full edit history — storing
-- prior versions of user text raises its own questions (who can read them,
-- what deletion means) that a typo fix does not justify.
--
-- Not time-limited. A window ("edit within 5 minutes") is the common
-- pattern, but it mostly punishes someone who notices a mistake late, and
-- the marker already tells the reader the text changed.

ALTER TABLE comments
  ADD COLUMN IF NOT EXISTS edited_at timestamptz;

COMMENT ON COLUMN comments.edited_at IS
  'When the author last edited this comment. NULL = never edited (the UI shows no marker). Set by socialService.updateComment; nothing else writes it.';

-- Verify: the column exists and every existing comment is unedited.
-- Expect edited = 0 and total = the full comment count.
SELECT count(*)                                   AS total,
       count(edited_at)                           AS edited,
       count(*) - count(edited_at)                AS never_edited
  FROM comments;
