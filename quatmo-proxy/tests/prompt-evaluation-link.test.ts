import { test, expect } from "bun:test";
import { enrichPromptEvaluations } from "../src/shared/promptTurns";

const time = 1790213697087;
const evaluation = {currentLabel:"mixed", iScoreTurn:1, eScoreTurn:0.9, features:{i2:0.85,e1:0.9}};
const monitor = {requestId:`chat-${time}-fixture`,createdAt:time,prompt:"fixture",output:"monitor",source:"client_reconstructed"};
const proxy = {createdAt:time,timestamp:time+22000,prompt:"fixture",output:"proxy",conversationId:"thread",classification:evaluation,featureVector:evaluation.features};

test("legacy proxy evaluation enriches a unique request without changing monitor evidence", () => {
  const result = enrichPromptEvaluations([monitor], [proxy, {...proxy,createdAt:time+1,prompt:"proxy only"}]);
  expect(result).toEqual([{...monitor,conversationId:"thread",classification:evaluation,featureVector:evaluation.features}]);
  expect(monitor).not.toHaveProperty("classification");
});

test("explicit unique request ID can link without legacy timing", () => {
  expect(enrichPromptEvaluations([monitor],[{requestId:monitor.requestId,classification:evaluation}])[0].classification).toEqual(evaluation);
});

test("legacy clock skew requires a unique exact prompt and complete response pair", () => {
  const raw={...proxy,createdAt:time+3000,output:monitor.output};
  expect(enrichPromptEvaluations([monitor],[raw])[0].classification).toEqual(evaluation);
  expect(enrichPromptEvaluations([monitor],[raw,{...raw,timestamp:time+1}])).toEqual([monitor]);
  const repeated={...monitor,createdAt:time+10000,requestId:"repeat"};
  expect(enrichPromptEvaluations([monitor,repeated],[raw])).toEqual([monitor,repeated]);
});

test("missing, ambiguous, conflicting and completed-time-only links never borrow an evaluation", () => {
  for (const [turns, raw] of [
    [[monitor], []],
    [[monitor], [proxy, {...proxy,classification:{currentLabel:"executive"}}]],
    [[monitor], [{...proxy,requestId:"different"}]],
    [[{...monitor,conversationId:"different"}], [proxy]],
    [[{...monitor,associationStatus:"DUPLICATE_CONFLICT"}], [proxy]],
    [[monitor], [{...proxy,createdAt:undefined,timestamp:time}]],
    [[monitor], [{...proxy,prompt:"different"}]],
    [[monitor,{...monitor,requestId:"another"}], [proxy]],
    [[monitor], [null,{},"bad"]],
  ] as any) {
    expect(enrichPromptEvaluations(turns,raw)).toEqual(turns);
  }
});
