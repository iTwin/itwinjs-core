/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { AccessToken, GuidString, Id64String } from "@itwin/core-bentley";
import { Range3dProps } from "@itwin/core-geometry";
import {
  DevToolsRpcInterface, IModelConnectionProps, IModelReadRpcInterface, IModelRpcProps, IModelTileRpcInterface, RpcInterface, RpcManager,
  SnapshotIModelRpcInterface,
} from "@itwin/core-common";
import { ECSchemaRpcInterface } from "@itwin/ecschema-rpcinterface-common";

export interface DepthBiasSnapshotInfo {
  readonly filePath: string;
  readonly modelId: Id64String;
  readonly categoryId: Id64String;
  readonly viewId: Id64String;
  readonly range: Range3dProps;
}

export interface AzuriteUsers {
  admin: AccessToken;
  readOnly: AccessToken;
  readWrite: AccessToken;
}

export abstract class TestRpcInterface extends RpcInterface {
  public static readonly interfaceName = "TestRpcInterface";
  public static interfaceVersion = "1.2.0";

  public static getClient(): TestRpcInterface {
    return RpcManager.getClientForInterface(TestRpcInterface);
  }
  public async openSnapshot(_filePath: string): Promise<IModelConnectionProps> {
    return this.forward(arguments);
  }
  public async closeIModel(_iModelKey: string): Promise<void> {
    return this.forward(arguments);
  }
  public async restartIModelHost(): Promise<void> {
    return this.forward(arguments);
  }
  public async executeTest(_iModelRpcProps: IModelRpcProps, _testName: string, _params: any): Promise<any> {
    return this.forward(arguments);
  }
  public async purgeStorageCache(): Promise<void> {
    return this.forward(arguments);
  }
  public async beginOfflineScope(): Promise<void> {
    return this.forward(arguments);
  }
  public async endOfflineScope(): Promise<void> {
    return this.forward(arguments);
  }
  public async startViewStore(): Promise<AzuriteUsers> {
    return this.forward(arguments);
  }
  public async stopViewStore(): Promise<void> {
    return this.forward(arguments);
  }
  public async writeTestOutputFile(_filePath: string, _content: string, _appendToFile: boolean = false): Promise<void> {
    return this.forward(arguments);
  }
  public async writeTestBinaryFile(_filePath: string, _base64Content: string): Promise<void> {
    return this.forward(arguments);
  }
  public async createDepthBiasSnapshot(_kind: "curvedSurface" | "roadway"): Promise<DepthBiasSnapshotInfo> {
    return this.forward(arguments);
  }
}

export abstract class EventsTestRpcInterface extends RpcInterface {
  public static readonly interfaceName = "EventsTestRpcInterface";
  public static interfaceVersion = "0.1.0";

  public static getClient(): EventsTestRpcInterface {
    return RpcManager.getClientForInterface(EventsTestRpcInterface);
  }

  // Set a event that would be fired from backend and received on frontend.
  public async echo(_id: GuidString, _message: string): Promise<void> { return this.forward(arguments); }
}

export const rpcInterfaces = [
  IModelReadRpcInterface,
  IModelTileRpcInterface,
  SnapshotIModelRpcInterface, // eslint-disable-line @typescript-eslint/no-deprecated
  TestRpcInterface,
  DevToolsRpcInterface,
  EventsTestRpcInterface,
  ECSchemaRpcInterface,
];
