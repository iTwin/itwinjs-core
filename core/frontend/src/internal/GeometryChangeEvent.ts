/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
import { Id64String } from "@itwin/core-bentley";
import { ElementGeometryChange, ModelGeometryChanges, ModelGeometryChangesProps } from "@itwin/core-common";

/** One editing notification. Index the wire data for tile trees, not the mutable ranges yielded to listeners.
 * @internal
 */
export class GeometryChangeEvent implements Iterable<ModelGeometryChanges> {
  readonly #props: ModelGeometryChangesProps[];
  #byModel?: Map<Id64String, ModelGeometryChangesProps>;

  public constructor(props: ModelGeometryChangesProps[]) {
    this.#props = props;
  }

  public [Symbol.iterator]() {
    return ModelGeometryChanges.iterator(this.#props);
  }

  public get modelIds(): Id64String[] {
    return this.#props.map((model) => model.id);
  }

  public findElementChanges(modelId: Id64String): Iterable<ElementGeometryChange> | undefined {
    if (this.#props.length <= 1) {
      const props = this.#props[0];
      return props?.id === modelId ? ElementGeometryChange.iterable(props) : undefined;
    }

    if (!this.#byModel) {
      this.#byModel = new Map();
      for (const props of this.#props)
        if (!this.#byModel.has(props.id))
          this.#byModel.set(props.id, props);
    }

    const match = this.#byModel.get(modelId);
    return match ? ElementGeometryChange.iterable(match) : undefined;
  }
}
