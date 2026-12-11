-- `User.studioId` means "the studio this person owns", not "a studio this
-- person works for". Accepting a team invitation used to write it, so a
-- creative who joined a second studio silently lost the first, and anyone who
-- had ever accepted an invitation kept studio-level access after leaving.
--
-- Team membership lives in "StudioMember" and can hold any number of studios,
-- so clear the pointer for everyone who is not the owner of the studio it
-- points at.
UPDATE "User" u
SET "studioId" = NULL
WHERE u."studioId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "StudioMember" m
    WHERE m."userId" = u."id"
      AND m."studioId" = u."studioId"
      AND m."role" = 'OWNER'
  );
