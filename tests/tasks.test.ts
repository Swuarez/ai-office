import { describe, it, expect } from "vitest";
import { openDb } from "../lib/db";
import { getRoomBySlug } from "../lib/rooms";
import { listAgentsByRoom } from "../lib/agents";
import {
  createTask,
  claimNextTask,
  setTaskStatus,
  appendEvent,
  listEvents,
  getTask,
  listTasksByRoom,
} from "../lib/tasks/store";

function setup() {
  const db = openDb(":memory:");
  const room = getRoomBySlug(db, "coding")!;
  const agent = listAgentsByRoom(db, room.id)[0];
  return { db, room, agent };
}

describe("tasks store", () => {
  it("creates queued task; explicit idle agent is preset but still queued until claimed", () => {
    const { db, room, agent } = setup();
    const t1 = createTask(db, { roomId: room.id, title: "one" });
    expect(t1.status).toBe("queued");
    expect(t1.assignedAgentId).toBeNull();

    const t2 = createTask(db, { roomId: room.id, title: "two", agentId: agent.id });
    expect(t2.status).toBe("queued");
    expect(t2.assignedAgentId).toBe(agent.id);
    db.close();
  });

  it("create with busy agent stays queued but preset to that agent", () => {
    const { db, room, agent } = setup();
    createTask(db, { roomId: room.id, title: "first", agentId: agent.id });
    const t2 = createTask(db, { roomId: room.id, title: "second", agentId: agent.id });
    expect(t2.status).toBe("queued");
    expect(t2.assignedAgentId).toBe(agent.id);
    db.close();
  });

  it("claimNextTask picks oldest matching queued task and refuses when busy", () => {
    const { db, room, agent } = setup();
    const a = createTask(db, { roomId: room.id, title: "a" });
    const b = createTask(db, { roomId: room.id, title: "b" });

    const claimed = claimNextTask(db, agent.id);
    expect(claimed?.id).toBe(a.id);
    expect(claimed?.status).toBe("assigned");

    // agent now has an assigned task -> busy
    expect(claimNextTask(db, agent.id)).toBeUndefined();

    setTaskStatus(db, a.id, "working");
    const claimed2 = claimNextTask(db, agent.id);
    expect(claimed2).toBeUndefined(); // still busy (working)

    setTaskStatus(db, a.id, "done");
    const next = claimNextTask(db, agent.id);
    expect(next?.id).toBe(b.id);
    db.close();
  });

  it("claimNextTask skips tasks preset to another agent", () => {
    const { db, room, agent } = setup();
    const researchRoom = getRoomBySlug(db, "research")!;
    const otherAgent = listAgentsByRoom(db, researchRoom.id)[0].id;
    // make the other agent busy so the preset task stays queued
    const busyTask = createTask(db, { roomId: researchRoom.id, title: "research work", agentId: otherAgent });
    claimNextTask(db, otherAgent);
    expect(getTask(db, busyTask.id)?.status).toBe("assigned");
    const mine = createTask(db, { roomId: room.id, title: "preset-other", agentId: otherAgent });
    const open = createTask(db, { roomId: room.id, title: "open" });
    const claimed = claimNextTask(db, agent.id);
    expect(claimed?.id).toBe(open.id);
    expect(mine.status).toBe("queued");
    db.close();
  });

  it("events append in order and parse back; listTasksByRoom newest first", () => {
    const { db, room } = setup();
    const t = createTask(db, { roomId: room.id, title: "evt" });
    appendEvent(db, t.id, "note", { text: "hello" });
    appendEvent(db, t.id, "tool_call", { name: "file_list", args: {} });
    const evs = listEvents(db, t.id);
    expect(evs.map(e => e.kind)).toEqual(["note", "tool_call"]);
    expect(evs[0].content).toEqual({ text: "hello" });

    const t2 = createTask(db, { roomId: room.id, title: "evt2" });
    expect(listTasksByRoom(db, room.id)[0].id).toBe(t2.id);
    expect(getTask(db, t.id)?.title).toBe("evt");
    db.close();
  });
});
