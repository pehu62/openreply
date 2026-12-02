-- Lists a reel can promise, keyed by caption hashtag or reel shortcode.
CREATE TABLE "ListLink" (
    "id" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ListLink_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "ListLink_workspaceId_key_key" ON "ListLink"("workspaceId", "key");

ALTER TABLE "ListLink" ADD CONSTRAINT "ListLink_workspaceId_fkey" FOREIGN KEY ("workspaceId") REFERENCES "Workspace"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Links created per list, kept apart from the campaign's own buttons.
ALTER TABLE "TrackedLink" ADD COLUMN "listKey" TEXT;
