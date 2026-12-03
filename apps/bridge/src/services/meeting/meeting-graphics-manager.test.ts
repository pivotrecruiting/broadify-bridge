const mockRendererClientConstructor = jest.fn();
jest.mock("../graphics/renderer/electron-renderer-client.js", () => ({
  ElectronRendererClient: class {
    constructor(...args: unknown[]) {
      mockRendererClientConstructor(...args);
    }
  },
}));

import { graphicsManager } from "../graphics/graphics-manager.js";
import {
  MEETING_GRAPHICS_BACK_FRAMEBUS_NAME,
  MEETING_GRAPHICS_FRONT_FRAMEBUS_NAME,
  MEETING_GRAPHICS_FRAMEBUS_SLOT_COUNT,
  meetingBackGraphicsManager,
  meetingFrontGraphicsManager,
} from "./meeting-graphics-manager.js";

describe("meeting graphics managers", () => {
  it("pins each meeting renderer child to its plane's bus through the spawn env", () => {
    expect(MEETING_GRAPHICS_BACK_FRAMEBUS_NAME).toBe("bfy-meet-gfx-back");
    expect(MEETING_GRAPHICS_FRONT_FRAMEBUS_NAME).toBe("bfy-meet-gfx-front");
    expect(MEETING_GRAPHICS_FRAMEBUS_SLOT_COUNT).toBe(3);
    expect(meetingBackGraphicsManager).toBeDefined();
    expect(meetingFrontGraphicsManager).toBeDefined();

    expect(mockRendererClientConstructor).toHaveBeenCalledWith({
      spawnEnv: {
        BRIDGE_FRAMEBUS_NAME: "bfy-meet-gfx-back",
        BRIDGE_FRAMEBUS_SLOT_COUNT: "3",
        BRIDGE_FRAMEBUS_PIXEL_FORMAT: "1",
      },
    });
    expect(mockRendererClientConstructor).toHaveBeenCalledWith({
      spawnEnv: {
        BRIDGE_FRAMEBUS_NAME: "bfy-meet-gfx-front",
        BRIDGE_FRAMEBUS_SLOT_COUNT: "3",
        BRIDGE_FRAMEBUS_PIXEL_FORMAT: "1",
      },
    });
  });

  it("leaves the Studio renderer child on the inherited process env", () => {
    expect(graphicsManager).toBeDefined();

    // Studio singleton first (its module loads first), then back, then front.
    expect(mockRendererClientConstructor).toHaveBeenCalledTimes(3);
    expect(mockRendererClientConstructor.mock.calls[0]).toEqual([]);
  });
});
