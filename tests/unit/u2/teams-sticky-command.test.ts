import { expect, it } from "vitest";
import { teamsCommand } from "../../../src/server/teams-board-command.js";
const id="00000000-0000-4000-8000-000000000001";
const envelope={ contract:"teams-v1", boardId:id, operationId:id, expectedBoardRevision:"1",
  preconditions:[],tabProof:"a".repeat(43) };
it("admits sticky creation and colour in the shared actor/history command envelope", () => {
  for (const action of [
    {kind:"create-sticky",id,text:"Fixture",position:{x:100,y:100},colour:"yellow"},
    {kind:"set-sticky-colour",id,colour:"pink"},
  ]) expect(teamsCommand.safeParse({...envelope,action}).success).toBe(true);
});
