/*---------------------------------------------------------------------------------------------
* Copyright (c) Bentley Systems, Incorporated. All rights reserved.
* See LICENSE.md in the project root for license terms and full copyright notice.
*--------------------------------------------------------------------------------------------*/
/** @packageDocumentation
 * @module ViewDefinitions
 */

import { Id64, Id64Array, Id64String, IModelStatus, JsonUtils } from "@itwin/core-bentley";
import {
  Angle, Matrix3d, Point2d, Point3d, Range2d, Range3d, StandardViewIndex, Transform, Vector3d, YawPitchRollAngles,
} from "@itwin/core-geometry";
import {
  AuxCoordSystem2dProps, AuxCoordSystem3dProps, AuxCoordSystemProps, BisCodeSpec, Camera, CategorySelectorProps, Code, CodeScopeProps,
  CodeSpec, ConcreteEntityTypes, EntityReferenceSet, IModelError, LightLocationProps, ModelSelectorProps, QueryBinder, RelatedElement,
  RelatedElementProps, resolveNavProp, resolveNavPropId, SpatialViewDefinitionProps, ViewAttachmentProps, ViewDefinition2dProps, ViewDefinition3dProps, ViewDefinitionProps, ViewDetails,
  ViewDetails3d,
} from "@itwin/core-common";
import { DefinitionElement, GraphicalElement2d, SpatialLocationElement } from "./Element";
import { EditTxn } from "./EditTxn";
import { IModelDb } from "./IModelDb";
import { DisplayStyle, DisplayStyle2d, DisplayStyle3d } from "./DisplayStyle";
import { IModelElementCloneContext } from "./IModelElementCloneContext";
import { CustomHandledProperty, DeserializeEntityArgs, ECSqlRow } from "./Entity";
import { _implicitTxn } from "./internal/Symbols";

/** Holds the list of Ids of GeometricModels displayed by a [[SpatialViewDefinition]]. Multiple SpatialViewDefinitions may point to the same ModelSelector.
 * @see [ModelSelectorState]($frontend)
 * @public @preview
 */
export class ModelSelector extends DefinitionElement {
  public static override get className(): string { return "ModelSelector"; }

  /** The array of modelIds of the GeometricModels displayed by this ModelSelector */
  public models: Id64String[];

  protected constructor(props: ModelSelectorProps, iModel: IModelDb) {
    super(props, iModel);
    this.models = props.models;
  }

  public override toJSON(): ModelSelectorProps {
    const val = super.toJSON() as ModelSelectorProps;
    val.models = this.models;
    return val;
  }

  /**
   * ModelSelector custom HandledProps includes 'models'.
   * @inheritdoc
   * @beta
   */
  protected static override readonly _customHandledProps: CustomHandledProperty[] = [
    { propertyName: "models", source: "Class" },
  ];

  /**
   * ModelSelector deserializes 'models'.
   * @inheritdoc
   * @beta
   */
  public static override deserialize(props: DeserializeEntityArgs): ModelSelectorProps {
    const elProps = super.deserialize(props) as ModelSelectorProps;
    const instance = props.row;
    elProps.models = props.iModel.withQueryReader("SELECT TargetECInstanceId FROM Bis.ModelSelectorRefersToModels WHERE SourceECInstanceId=?", (reader): Id64Array => {
      const ids: Id64Array = [];
      for (const row of reader) {
        ids.push(row[0]);
      }
      return ids;
    }, new QueryBinder().bindId(1, instance.id));
    return elProps;
  }

  protected override collectReferenceIds(referenceIds: EntityReferenceSet): void {
    super.collectReferenceIds(referenceIds);
    this.models.forEach((modelId: Id64String) => referenceIds.addModel(modelId));
  }

  /** Create a Code for a ModelSelector given a name that is meant to be unique within the scope of the specified DefinitionModel.
   * @param iModel  The IModelDb
   * @param scopeModelId The Id of the DefinitionModel that contains the ModelSelector and provides the scope for its name.
   * @param codeValue The ModelSelector name
   */
  public static createCode(iModel: IModelDb, scopeModelId: CodeScopeProps, codeValue: string): Code {
    const codeSpec: CodeSpec = iModel.codeSpecs.getByName(BisCodeSpec.modelSelector);
    return new Code({ spec: codeSpec.id, scope: scopeModelId, value: codeValue });
  }

  /**
   * Create a ModelSelector to select which Models are displayed by a ViewDefinition.
   * @param iModelDb The iModel
   * @param definitionModelId The [[DefinitionModel]]
   * @param name The name/CodeValue of the ModelSelector
   * @param models Array of models to select for display
   * @returns The newly constructed ModelSelector element.
   * @throws [[IModelError]] if unable to create the element.
   */
  public static create(iModelDb: IModelDb, definitionModelId: Id64String, name: string, models: Id64Array): ModelSelector {
    const modelSelectorProps: ModelSelectorProps = {
      classFullName: this.classFullName,
      code: this.createCode(iModelDb, definitionModelId, name),
      model: definitionModelId,
      models,
      isPrivate: false,
    };
    return new ModelSelector(modelSelectorProps, iModelDb);
  }
  /**
   * Insert a ModelSelector to select which Models are displayed by a ViewDefinition.
   * @param iModelDb Insert into this iModel
   * @param definitionModelId Insert the new ModelSelector into this DefinitionModel
   * @param name The name/CodeValue of the ModelSelector
   * @param models Array of models to select for display
   * @returns The Id of the newly inserted ModelSelector element.
   * @throws [[IModelError]] if unable to insert the element.
   * @beta
   */
  public static insert(txn: EditTxn, definitionModelId: Id64String, name: string, models: Id64Array): Id64String;
  /** @deprecated in 5.9.0 - might be removed in next major version. Use ModelSelector.insert(txn, ...) instead. */
  public static insert(iModelDb: IModelDb, definitionModelId: Id64String, name: string, models: Id64Array): Id64String;
  public static insert(txnOrDb: EditTxn | IModelDb, definitionModelId: Id64String, name: string, models: Id64Array): Id64String {
    const txn = txnOrDb instanceof EditTxn ? txnOrDb : txnOrDb[_implicitTxn];
    const modelSelector = this.create(txn.iModel, definitionModelId, name, models);
    return modelSelector.insert(txn);
  }
}

/** Holds a list of Ids of Categories to be displayed in a view.
 * @see [CategorySelectorState]($frontend)
 * See [how to create a CategorySelector]($docs/learning/backend/CreateElements.md#CategorySelector).
 * @public @preview
 */
export class CategorySelector extends DefinitionElement {
  public static override get className(): string { return "CategorySelector"; }
  /** The array of element Ids of the Categories selected by this CategorySelector */
  public categories: Id64String[];

  protected constructor(props: CategorySelectorProps, iModel: IModelDb) {
    super(props, iModel);
    this.categories = props.categories;
  }

  public override toJSON(): CategorySelectorProps {
    const val = super.toJSON() as CategorySelectorProps;
    val.categories = this.categories;
    return val;
  }

  /**
   * CategorySelector custom HandledProps includes 'categories'.
   * @inheritdoc
   * @beta
   */
  protected static override readonly _customHandledProps: CustomHandledProperty[] = [
    { propertyName: "categories", source: "Class" },
  ];

  /**
   * CategorySelector deserializes 'categories'.
   * @inheritdoc
   * @beta
   */
  public static override deserialize(props: DeserializeEntityArgs): CategorySelectorProps {
    const elProps = super.deserialize(props) as CategorySelectorProps;
    const instance = props.row;
    elProps.categories = props.iModel.withQueryReader("SELECT TargetECInstanceId FROM Bis.CategorySelectorRefersToCategories WHERE SourceECInstanceId=?", (reader): Id64Array => {
      const ids: Id64Array = [];
      for (const row of reader) {
        ids.push(row[0]);
      }
      return ids;
    }, new QueryBinder().bindId(1, instance.id));
    return elProps;
  }

  protected override collectReferenceIds(referenceIds: EntityReferenceSet): void {
    super.collectReferenceIds(referenceIds);
    this.categories.forEach((categoryId: Id64String) => referenceIds.addElement(categoryId));
  }

  /** Create a Code for a CategorySelector given a name that is meant to be unique within the scope of the specified DefinitionModel.
   * @param iModel  The IModelDb
   * @param scopeModelId The Id of the DefinitionModel that contains the CategorySelector and provides the scope for its name.
   * @param codeValue The CategorySelector name
   */
  public static createCode(iModel: IModelDb, scopeModelId: CodeScopeProps, codeValue: string): Code {
    const codeSpec: CodeSpec = iModel.codeSpecs.getByName(BisCodeSpec.categorySelector);
    return new Code({ spec: codeSpec.id, scope: scopeModelId, value: codeValue });
  }

  /**
   * Create a CategorySelector to select which categories are displayed by a ViewDefinition.
   * @param iModelDb The iModel
   * @param definitionModelId The [[DefinitionModel]]
   * @param name The name of the CategorySelector
   * @param categories Array of categories to select for display
   * @returns The newly constructed CategorySelector element.
   * @throws [[IModelError]] if unable to create the element.
   */
  public static create(iModelDb: IModelDb, definitionModelId: Id64String, name: string, categories: Id64Array): CategorySelector {
    const categorySelectorProps: CategorySelectorProps = {
      classFullName: this.classFullName,
      code: this.createCode(iModelDb, definitionModelId, name),
      model: definitionModelId,
      categories,
      isPrivate: false,
    };
    return new CategorySelector(categorySelectorProps, iModelDb);
  }

  /**
   * Insert a CategorySelector to select which categories are displayed by a ViewDefinition.
   * @param iModelDb Insert into this iModel
   * @param definitionModelId Insert the new CategorySelector into this DefinitionModel
   * @param name The name of the CategorySelector
   * @param categories Array of categories to select for display
   * @returns The Id of the newly inserted CategorySelector element.
   * @throws [[IModelError]] if unable to insert the element.
   * @beta
   */
  public static insert(txn: EditTxn, definitionModelId: Id64String, name: string, categories: Id64Array): Id64String;
  /** @deprecated in 5.9.0 - might be removed in next major version. Use CategorySelector.insert(txn, ...) instead. */
  public static insert(iModelDb: IModelDb, definitionModelId: Id64String, name: string, categories: Id64Array): Id64String;
  public static insert(txnOrDb: EditTxn | IModelDb, definitionModelId: Id64String, name: string, categories: Id64Array): Id64String {
    const txn = txnOrDb instanceof EditTxn ? txnOrDb : txnOrDb[_implicitTxn];
    const categorySelector = this.create(txn.iModel, definitionModelId, name, categories);
    return categorySelector.insert(txn);
  }
}

/**
 * The definition element for a view. ViewDefinitions specify the area/volume that is viewed, the Ids of a DisplayStyle and a CategorySelector,
 * plus additional view-specific parameters in their [[Element.jsonProperties]].
 * Subclasses of ViewDefinition determine which model(s) are viewed.
 * @note ViewDefinition is only available in the backend. See [ViewState]($frontend) for usage in the frontend.
 * @public @preview
 */
export abstract class ViewDefinition extends DefinitionElement {
  public static override get className(): string { return "ViewDefinition"; }

  /** The Id of the [[CategorySelector]] for this ViewDefinition. */
  public get categorySelectorId(): Id64String { return this.categorySelector.id; }
  public set categorySelectorId(id: Id64String) { this.categorySelector = { ...this.categorySelector, id }; }

  /** The Id of the [[DisplayStyle]] for this ViewDefinition. */
  public get displayStyleId(): Id64String { return this.displayStyle.id; }
  public set displayStyleId(id: Id64String) { this.displayStyle = { ...this.displayStyle, id }; }

  /** The [[CategorySelector]] referenced by this ViewDefinition. */
  public categorySelector: RelatedElementProps;

  /** The [[DisplayStyle]] referenced by this ViewDefinition. */
  public displayStyle: RelatedElementProps;

  protected constructor(props: ViewDefinitionProps, iModel: IModelDb) {
    super(props, iModel);

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const categorySelectorId = Id64.fromJSON(resolveNavPropId(props.categorySelector, props.categorySelectorId));
    if (Id64.isInvalid(categorySelectorId))
      throw new IModelError(IModelStatus.BadArg, `categorySelectorId is invalid`);
    this.categorySelector = { id: categorySelectorId, relClassName: props.categorySelector?.relClassName };

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const displayStyleId = Id64.fromJSON(resolveNavPropId(props.displayStyle, props.displayStyleId));
    if (Id64.isInvalid(displayStyleId))
      throw new IModelError(IModelStatus.BadArg, `displayStyleId is invalid`);
    this.displayStyle = { id: displayStyleId, relClassName: props.displayStyle?.relClassName };
  }

  /**
   * ViewDefinition custom HandledProps includes 'categorySelector', and 'displayStyle'.
   * @inheritdoc
   * @beta
   */
  protected static override readonly _customHandledProps: CustomHandledProperty[] = [
    { propertyName: "categorySelector", source: "Class" },
    { propertyName: "categorySelectorId", source: "Class" },
    { propertyName: "displayStyle", source: "Class" },
    { propertyName: "displayStyleId", source: "Class" },
  ];

  /**
   * ViewDefinition deserializes 'categorySelector', and 'displayStyle'.
   * @inheritdoc
   * @beta
   */
  public static override deserialize(props: DeserializeEntityArgs): ViewDefinitionProps {
    const elProps = super.deserialize(props) as ViewDefinitionProps;
    const instance = props.row;
    if (instance.isPrivate !== undefined)
      elProps.isPrivate = instance.isPrivate;

    elProps.categorySelector = instance.categorySelector;
    if (elProps.categorySelector?.relClassName)
      elProps.categorySelector.relClassName = elProps.categorySelector.relClassName.replace(":", ".");

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    elProps.categorySelectorId = instance.categorySelector.id;  // for backward compatibility

    elProps.displayStyle = instance.displayStyle;
    if (elProps.displayStyle?.relClassName)
      elProps.displayStyle.relClassName = elProps.displayStyle.relClassName.replace(":", ".");

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    elProps.displayStyleId = instance.displayStyle.id;  // for backward compatibility

    return elProps;
  }

  /**
   * ViewDefinition serializes 'categorySelector', and 'displayStyle'.
   * @inheritdoc
   * @beta
   */
  public static override serialize(props: ViewDefinitionProps, _iModel: IModelDb): ECSqlRow {
    const inst = super.serialize(props, _iModel);
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    inst.categoryselector = resolveNavProp(props.categorySelector, props.categorySelectorId);

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    inst.displayStyle = resolveNavProp(props.displayStyle, props.displayStyleId);
    return inst;
  }

  public override toJSON(): ViewDefinitionProps {
    const json = super.toJSON() as ViewDefinitionProps;
    json.categorySelector = this.categorySelector;
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    json.categorySelectorId = this.categorySelectorId;  // for backward compatibility

    json.displayStyle = this.displayStyle;
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    json.displayStyleId = this.displayStyleId;  // for backward compatibility
    return json;
  }

  protected override collectReferenceIds(referenceIds: EntityReferenceSet): void {
    super.collectReferenceIds(referenceIds);
    referenceIds.addElement(this.categorySelectorId);
    referenceIds.addElement(this.displayStyleId);
    const acsId: Id64String = this.getAuxiliaryCoordinateSystemId();
    if (Id64.isValidId64(acsId)) {
      referenceIds.addElement(acsId);
    }
  }

  /** @beta */
  public static override readonly requiredReferenceKeys: ReadonlyArray<string> = [...super.requiredReferenceKeys, "categorySelectorId", "displayStyleId"];
  /** @alpha */
  public static override readonly requiredReferenceKeyTypeMap: Record<string, ConcreteEntityTypes> = {
    ...super.requiredReferenceKeyTypeMap,
    categorySelectorId: ConcreteEntityTypes.Element,
    displayStyleId: ConcreteEntityTypes.Element,
  };

  /** @beta */
  protected static override async onCloned(context: IModelElementCloneContext, sourceElementProps: ViewDefinitionProps, targetElementProps: ViewDefinitionProps): Promise<void> {
    await super.onCloned(context, sourceElementProps, targetElementProps);
    if (context.isBetweenIModels && targetElementProps.jsonProperties && targetElementProps.jsonProperties.viewDetails) {
      const acsId: Id64String = Id64.fromJSON(targetElementProps.jsonProperties.viewDetails.acs);
      if (Id64.isValidId64(acsId)) {
        targetElementProps.jsonProperties.viewDetails.acs = context.findTargetElementId(acsId);
      }
    }
  }

  /** Type guard for `instanceof ViewDefinition3d`  */
  public isView3d(): this is ViewDefinition3d { return this instanceof ViewDefinition3d; }
  /** Type guard for 'instanceof ViewDefinition2d` */
  public isView2d(): this is ViewDefinition2d { return this instanceof ViewDefinition2d; }
  /** Type guard for `instanceof SpatialViewDefinition` */
  public isSpatialView(): this is SpatialViewDefinition { return this instanceof SpatialViewDefinition; }
  /** Type guard for 'instanceof DrawingViewDefinition' */
  public isDrawingView(): this is DrawingViewDefinition { return this instanceof DrawingViewDefinition; }

  /** Load this view's DisplayStyle from the IModelDb. */
  public loadDisplayStyle(): DisplayStyle { return this.iModel.elements.getElement<DisplayStyle>(this.displayStyleId); }

  /** Load this view's CategorySelector from the IModelDb. */
  public loadCategorySelector(): CategorySelector { return this.iModel.elements.getElement<CategorySelector>(this.categorySelectorId); }

  /** Provides access to optional detail settings for this view. */
  public abstract get details(): ViewDetails;

  /** The Id of the AuxiliaryCoordinateSystem for this ViewDefinition, or an invalid Id if no ACS is defined. */
  public getAuxiliaryCoordinateSystemId(): Id64String {
    return this.details.auxiliaryCoordinateSystemId;
  }

  /** Set or clear the AuxiliaryCoordinateSystem for this ViewDefinition.
   * @param acsId The Id of the new AuxiliaryCoordinateSystem. If `Id64.invalid` is passed, then no AuxiliaryCoordinateSystem will be used.
   */
  public setAuxiliaryCoordinateSystemId(acsId: Id64String) {
    this.details.auxiliaryCoordinateSystemId = acsId;
  }

  /** Create a Code for a ViewDefinition given a name that is meant to be unique within the scope of the specified DefinitionModel.
   * @param iModel  The IModelDb
   * @param scopeModelId The Id of the DefinitionModel to contain the ViewDefinition and provides the scope for its name.
   * @param codeValue The ViewDefinition name
   */
  public static createCode(iModel: IModelDb, scopeModelId: CodeScopeProps, codeValue: string): Code {
    const codeSpec: CodeSpec = iModel.codeSpecs.getByName(BisCodeSpec.viewDefinition);
    return new Code({ spec: codeSpec.id, scope: scopeModelId, value: codeValue });
  }
}

/** Defines a view of one or more 3d models.
 * @public @preview
 */
export abstract class ViewDefinition3d extends ViewDefinition {
  private readonly _details: ViewDetails3d;
  public static override get className(): string { return "ViewDefinition3d"; }
  /** If true, camera is used. Otherwise, use an orthographic projection. */
  public cameraOn: boolean;
  /** The lower left back corner of the view frustum. */
  public origin: Point3d;
  /** The extent (size) of the view frustum, in meters, along its x,y,z axes. */
  public extents: Vector3d;
  /** Rotation from world coordinates to view coordinates. */
  public angles: YawPitchRollAngles;
  /** The camera used for this view, if `cameraOn` is true. */
  public camera: Camera;

  protected constructor(props: ViewDefinition3dProps, iModel: IModelDb) {
    super(props, iModel);
    this.cameraOn = JsonUtils.asBool(props.cameraOn);
    this.origin = Point3d.fromJSON(props.origin);
    this.extents = Vector3d.fromJSON(props.extents);
    this.angles = YawPitchRollAngles.fromJSON(props.angles);
    this.camera = new Camera(props.camera);
    this._details = new ViewDetails3d(this.jsonProperties);
  }

  /**
   * ViewDefinition3d custom HandledProps includes 'eyePoint', 'focusDistance', 'lensAngle', 'yaw', 'pitch', 'roll',
   * 'origin', 'extents', and 'isCameraOn'.
   * @inheritdoc
   * @beta
   */
  protected static override readonly _customHandledProps: CustomHandledProperty[] = [
    { propertyName: "eyePoint", source: "Class" },
    { propertyName: "focusDistance", source: "Class" },
    { propertyName: "lensAngle", source: "Class" },
    { propertyName: "yaw", source: "Class" },
    { propertyName: "roll", source: "Class" },
    { propertyName: "pitch", source: "Class" },
    { propertyName: "origin", source: "Class" },
    { propertyName: "extents", source: "Class" },
    { propertyName: "isCameraOn", source: "Class" },
  ];

  /**
   * ViewDefinition3d deserializes 'eyePoint', 'focusDistance', 'lensAngle', 'yaw', 'pitch', 'roll',
   * 'origin', 'extents', and 'isCameraOn'.
   * @inheritdoc
   * @beta
   */
  public static override deserialize(props: DeserializeEntityArgs): ViewDefinition3dProps {
    const instance = props.row;
    const elProps = super.deserialize(props) as ViewDefinition3dProps;
    // ViewDefinition3dProps
    elProps.cameraOn = instance.isCameraOn as boolean;
    elProps.origin = [instance.origin.x, instance.origin.y, instance.origin.z];
    elProps.extents = [instance.extents.x, instance.extents.y, instance.extents.z];
    elProps.camera = { eye: [instance.eyePoint.x, instance.eyePoint.y, instance.eyePoint.z], focusDist: instance.focusDistance, lens: Angle.createRadians(instance.lensAngle).toJSON() };
    elProps.angles = YawPitchRollAngles.createDegrees(instance.yaw ?? 0, instance.pitch ?? 0, instance.roll ?? 0).toJSON();
    return elProps;
  }

  /**
   * ViewDefinition3d serializes 'eyePoint', 'focusDistance', 'lensAngle', 'yaw', 'pitch', 'roll',
   * 'origin', 'extents', and 'isCameraOn'.
   * @inheritdoc
   * @beta
   */
  public static override serialize(props: ViewDefinition3dProps, _iModel: IModelDb): ECSqlRow {
    const row = super.serialize(props, _iModel);
    row.isCameraOn = props.cameraOn;
    row.eyePoint = props.camera.eye;
    row.focusDistance = props.camera.focusDist;
    row.lensAngle = props.camera.lens;
    if (props.angles) {
      row.yaw = props.angles.yaw;
      row.roll = props.angles.roll;
      row.pitch = props.angles.pitch;
    }
    return row;
  }

  public override toJSON(): ViewDefinition3dProps {
    const val = super.toJSON() as ViewDefinition3dProps;
    val.cameraOn = this.cameraOn;
    val.origin = this.origin;
    val.extents = this.extents;
    val.angles = this.angles;
    val.camera = this.camera;
    return val;
  }

  /** Provides access to optional detail settings for this view. */
  public get details(): ViewDetails3d { return this._details; }

  /** Load this view's DisplayStyle3d from the IModelDb. */
  public loadDisplayStyle3d(): DisplayStyle3d { return this.iModel.elements.getElement<DisplayStyle3d>(this.displayStyleId); }
}

/** Defines a view of one or more SpatialModels.
 * The list of viewed models is stored by the ModelSelector.
 *
 * This is how a SpatialViewDefinition selects the elements to display:
 *
 *  SpatialViewDefinition
 *    * ModelSelector
 *        * ModelIds  -------> SpatialModels    <----------GeometricElement3d.Model
 *    * CategorySelector
 *        * CategoryIds -----> SpatialCategories <----------GeometricElement3d.Category
 * @public @preview
 */
export class SpatialViewDefinition extends ViewDefinition3d {
  public static override get className(): string { return "SpatialViewDefinition"; }

  /** The Id of the [[ModelSelector]] for this SpatialViewDefinition. */
  public get modelSelectorId(): Id64String { return this.modelSelector.id; }
  public set modelSelectorId(id: Id64String) { this.modelSelector = { ...this.modelSelector, id }; }

  /** Navigation property identifying the [[ModelSelector]] element for this view. */
  public modelSelector: RelatedElementProps;

  protected constructor(props: SpatialViewDefinitionProps, iModel: IModelDb) {
    super(props, iModel);
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const modelSelectorId = Id64.fromJSON(resolveNavPropId(props.modelSelector, props.modelSelectorId));
    if (Id64.isInvalid(modelSelectorId))
      throw new IModelError(IModelStatus.BadArg, `modelSelectorId is invalid`);
    this.modelSelector = { id: modelSelectorId, relClassName: props.modelSelector?.relClassName };
  }

  /** Construct a SpatialViewDefinition from its JSON representation. */
  public static fromJSON(props: Omit<SpatialViewDefinitionProps, "classFullName">, iModel: IModelDb) {
    return new SpatialViewDefinition({ ...props, classFullName: this.classFullName }, iModel);
  }

  public override toJSON(): SpatialViewDefinitionProps {
    const json = super.toJSON() as SpatialViewDefinitionProps;
    json.modelSelector = this.modelSelector;
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    json.modelSelectorId = this.modelSelectorId;  // for backward compatibility
    return json;
  }

  /**
   * SpatialViewDefinition custom HandledProps includes 'modelSelector'.
   * @inheritdoc
   * @beta
   */
  protected static override readonly _customHandledProps: CustomHandledProperty[] = [
    { propertyName: "modelSelector", source: "Class" },
    { propertyName: "modelSelectorId", source: "Class" }
  ];

  /**
   * SpatialViewDefinition deserializes 'modelSelector'.
   * @inheritdoc
   * @beta
   */
  public static override deserialize(props: DeserializeEntityArgs): SpatialViewDefinitionProps {
    const elProps = super.deserialize(props) as SpatialViewDefinitionProps;
    const instance = props.row;
    elProps.modelSelector = instance.modelSelector;
    if (elProps.modelSelector?.relClassName)
      elProps.modelSelector.relClassName = elProps.modelSelector.relClassName.replace(":", ".");

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    elProps.modelSelectorId = instance.modelSelector.id;  // for backward compatibility

    return elProps;
  }

  /**
   * SpatialViewDefinition serializes 'modelSelector'.
   * @inheritdoc
   * @beta
   */
  public static override serialize(props: SpatialViewDefinitionProps, _iModel: IModelDb): ECSqlRow {
    const inst = super.serialize(props, _iModel);
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    inst.modelSelector = resolveNavProp(props.modelSelector, props.modelSelectorId);
    return inst;
  }

  protected override collectReferenceIds(referenceIds: EntityReferenceSet): void {
    super.collectReferenceIds(referenceIds);
    referenceIds.addElement(this.modelSelectorId);
  }

  /** @beta */
  public static override readonly requiredReferenceKeys: ReadonlyArray<string> = [...super.requiredReferenceKeys, "modelSelectorId"];

  /** @alpha */
  public static override readonly requiredReferenceKeyTypeMap: Record<string, ConcreteEntityTypes> = {
    ...super.requiredReferenceKeyTypeMap,
    modelSelectorId: ConcreteEntityTypes.Element,
  };

  /** Load this view's ModelSelector from the IModelDb. */
  public loadModelSelector(): ModelSelector { return this.iModel.elements.getElement<ModelSelector>(this.modelSelectorId); }
  /**
   * Create a SpatialViewDefinition with the camera turned on.
   * @param iModelDb The iModel
   * @param definitionModelId The [[DefinitionModel]]
   * @param name The name/CodeValue of the view
   * @param modelSelectorId The [[ModelSelector]] that this view should use
   * @param categorySelectorId The [[CategorySelector]] that this view should use
   * @param displayStyleId The [[DisplayStyle3d]] that this view should use
   * @param range Defines the view origin and extents
   * @param standardView Optionally defines the view's rotation
   * @param cameraAngle Camera angle in radians.
   * @returns The newly constructed SpatialViewDefinition element
   * @throws [[IModelError]] if there is a problem creating the view
   */
  public static createWithCamera(iModelDb: IModelDb, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView = StandardViewIndex.Iso, cameraAngle = Angle.piOver2Radians): SpatialViewDefinition {
    const rotation = Matrix3d.createStandardWorldToView(standardView);
    const angles = YawPitchRollAngles.createFromMatrix3d(rotation);
    const rotationTransform = Transform.createOriginAndMatrix(undefined, rotation);
    const rotatedRange = rotationTransform.multiplyRange(range);
    const cameraDistance = 2 * (rotatedRange.diagonal().magnitudeXY() / 2.0) / Math.tan(cameraAngle / 2.0);
    const cameraLocation = rotatedRange.diagonalFractionToPoint(.5);    // Start at center.
    cameraLocation.z += cameraDistance;                                 // Back up by camera distance.
    rotation.multiplyTransposeVectorInPlace(cameraLocation);

    const viewDefinitionProps: SpatialViewDefinitionProps = {
      classFullName: this.classFullName,
      model: definitionModelId,
      code: this.createCode(iModelDb, definitionModelId, name),
      /* eslint-disable @typescript-eslint/no-deprecated -- required by SpatialViewDefinitionProps until removal */
      modelSelectorId,
      categorySelectorId,
      displayStyleId,
      /* eslint-enable @typescript-eslint/no-deprecated */
      origin: rotation.multiplyTransposeXYZ(rotatedRange.low.x, rotatedRange.low.y, rotatedRange.low.z),
      extents: rotatedRange.diagonal(),
      angles,
      cameraOn: true,
      camera: { lens: { radians: cameraAngle }, focusDist: cameraDistance, eye: cameraLocation },
    };

    return new SpatialViewDefinition(viewDefinitionProps, iModelDb);
  }
  /**
   * Insert an SpatialViewDefinition with the camera turned on.
   * @see [[createWithCamera]] for details.
   * @returns The Id of the newly inserted SpatialViewDefinition element
   * @throws [[IModelError]] if there is an insert problem.
   * @beta
   */
  public static insertWithCamera(txn: EditTxn, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView?: StandardViewIndex, cameraAngle?: number): Id64String;
  /** @deprecated in 5.9.0 - might be removed in next major version. Use SpatialViewDefinition.insertWithCamera(txn, ...) instead. */
  public static insertWithCamera(iModelDb: IModelDb, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView?: StandardViewIndex, cameraAngle?: number): Id64String;
  public static insertWithCamera(txnOrDb: EditTxn | IModelDb, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView = StandardViewIndex.Iso, cameraAngle = Angle.piOver2Radians): Id64String {
    const txn = txnOrDb instanceof EditTxn ? txnOrDb : txnOrDb[_implicitTxn];
    const viewDefinition = this.createWithCamera(txn.iModel, definitionModelId, name, modelSelectorId, categorySelectorId, displayStyleId, range, standardView, cameraAngle);
    return viewDefinition.insert(txn);
  }
}

/** Defines a spatial view that displays geometry on the image plane using a parallel orthographic projection.
 * See [how to create a OrthographicViewDefinition]($docs/learning/backend/CreateElements.md#OrthographicViewDefinition).
 * @public @preview
 */
export class OrthographicViewDefinition extends SpatialViewDefinition {
  public static override get className(): string { return "OrthographicViewDefinition"; }

  constructor(props: SpatialViewDefinitionProps, iModel: IModelDb) { super(props, iModel); }

  /**
   * Create an OrthographicViewDefinition
   * @param iModelDb The iModel
   * @param definitionModelId The [[DefinitionModel]]
   * @param name The name/CodeValue of the view
   * @param modelSelectorId The [[ModelSelector]] that this view should use
   * @param categorySelectorId The [[CategorySelector]] that this view should use
   * @param displayStyleId The [[DisplayStyle3d]] that this view should use
   * @param range Defines the view origin and extents
   * @param standardView Optionally defines the view's rotation
   * @returns The newly constructed OrthographicViewDefinition element
   * @throws [[IModelError]] if there is a problem creating the view
   */
  public static create(iModelDb: IModelDb, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView = StandardViewIndex.Iso): OrthographicViewDefinition {
    const rotation = Matrix3d.createStandardWorldToView(standardView);
    const angles = YawPitchRollAngles.createFromMatrix3d(rotation);
    const rotationTransform = Transform.createOriginAndMatrix(undefined, rotation);
    const rotatedRange = rotationTransform.multiplyRange(range);
    const viewDefinitionProps: SpatialViewDefinitionProps = {
      classFullName: this.classFullName,
      model: definitionModelId,
      code: this.createCode(iModelDb, definitionModelId, name),
      /* eslint-disable @typescript-eslint/no-deprecated -- required by SpatialViewDefinitionProps until removal */
      modelSelectorId,
      categorySelectorId,
      displayStyleId,
      /* eslint-enable @typescript-eslint/no-deprecated */
      origin: rotation.multiplyTransposeXYZ(rotatedRange.low.x, rotatedRange.low.y, rotatedRange.low.z),
      extents: rotatedRange.diagonal(),
      angles,
      cameraOn: false,
      camera: new Camera(), // not used when cameraOn === false
    };
    return new OrthographicViewDefinition(viewDefinitionProps, iModelDb);
  }

  /**
   * Insert an OrthographicViewDefinition
   * @param iModelDb Insert into this iModel
   * @param definitionModelId Insert the new OrthographicViewDefinition into this DefinitionModel
   * @param name The name/CodeValue of the view
   * @param modelSelectorId The [[ModelSelector]] that this view should use
   * @param categorySelectorId The [[CategorySelector]] that this view should use
   * @param displayStyleId The [[DisplayStyle3d]] that this view should use
   * @param range Defines the view origin and extents
   * @param standardView Optionally defines the view's rotation
   * @returns The Id of the newly inserted OrthographicViewDefinition element
   * @throws [[IModelError]] if there is an insert problem.
   * @beta
   */
  public static insert(txn: EditTxn, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView?: StandardViewIndex): Id64String;
  /** @deprecated in 5.9.0 - might be removed in next major version. Use OrthographicViewDefinition.insert(txn, ...) instead. */
  public static insert(iModelDb: IModelDb, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView?: StandardViewIndex): Id64String;
  public static insert(txnOrDb: EditTxn | IModelDb, definitionModelId: Id64String, name: string, modelSelectorId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range3d, standardView = StandardViewIndex.Iso): Id64String {
    const txn = txnOrDb instanceof EditTxn ? txnOrDb : txnOrDb[_implicitTxn];
    const viewDefinition = this.create(txn.iModel, definitionModelId, name, modelSelectorId, categorySelectorId, displayStyleId, range, standardView);
    return viewDefinition.insert(txn);
  }

  /** Set a new viewed range without changing the rotation or any other properties. */
  public setRange(range: Range3d): void {
    const rotation = this.angles.toMatrix3d();
    const rotationTransform = Transform.createOriginAndMatrix(undefined, rotation);
    const rotatedRange = rotationTransform.multiplyRange(range);
    this.origin = Point3d.createFrom(rotation.multiplyTransposeXYZ(rotatedRange.low.x, rotatedRange.low.y, rotatedRange.low.z));
    this.extents = rotatedRange.diagonal();
  }
}

/** Defines a view of a single 2d model. Each 2d model has its own coordinate system, so only one may appear per view.
 * @public @preview
 */
export class ViewDefinition2d extends ViewDefinition {
  private readonly _details: ViewDetails;

  public static override get className(): string { return "ViewDefinition2d"; }

  /** The Id of the Model displayed by this view. */
  public get baseModelId(): Id64String { return this.baseModel.id; }
  public set baseModelId(id: Id64String) { this.baseModel = { ...this.baseModel, id }; }

  /** The base model navigation property for this view, aligned with the EC schema name. */
  public baseModel: RelatedElementProps;
  /** The lower-left corner of this view in Model coordinates. */
  public origin: Point2d;
  /** The delta (size) of this view, in meters, aligned with view x,y. */
  public delta: Point2d;
  /** The rotation of this view. */
  public angle: Angle;

  protected constructor(props: ViewDefinition2dProps, iModel: IModelDb) {
    super(props, iModel);
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    const baseModelId = Id64.fromJSON(resolveNavPropId(props.baseModel, props.baseModelId));
    if (Id64.isInvalid(baseModelId))
      throw new IModelError(IModelStatus.BadArg, `baseModelId is invalid`);
    this.baseModel = { id: baseModelId, relClassName: props.baseModel?.relClassName };

    this.origin = Point2d.fromJSON(props.origin);
    this.delta = Point2d.fromJSON(props.delta);
    this.angle = Angle.fromJSON(props.angle);
    this._details = new ViewDetails(this.jsonProperties);
  }

  public override toJSON(): ViewDefinition2dProps {
    const val = super.toJSON() as ViewDefinition2dProps;
    val.baseModel = this.baseModel;
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    val.baseModelId = this.baseModelId;

    val.origin = this.origin;
    val.delta = this.delta;
    val.angle = this.angle;
    return val;
  }

  /**
   * ViewDefinition2d custom HandledProps includes 'baseModel', 'origin', 'extents', and 'rotationAngle'.
   * @inheritdoc
   * @beta
   */
  protected static override readonly _customHandledProps: CustomHandledProperty[] = [
    { propertyName: "baseModel", source: "Class" },
    { propertyName: "baseModelId", source: "Class" },
    { propertyName: "origin", source: "Class" },
    { propertyName: "extents", source: "Class" },
    { propertyName: "rotationAngle", source: "Class" },
  ];

  /**
   * ViewDefinition2d deserializes 'baseModel', 'origin', 'extents', and 'rotationAngle'.
   * @inheritdoc
   * @beta
   */
  public static override deserialize(props: DeserializeEntityArgs): ViewDefinition2dProps {
    const elProps = super.deserialize(props) as ViewDefinition2dProps;
    const instance = props.row;

    elProps.baseModel = instance.baseModel;
    if (elProps.baseModel?.relClassName)
      elProps.baseModel.relClassName = elProps.baseModel.relClassName.replace(":", ".");

    // eslint-disable-next-line @typescript-eslint/no-deprecated
    elProps.baseModelId = instance.baseModel.id;  // for backward compatibility

    elProps.origin = [instance.origin.x, instance.origin.y];
    elProps.delta = [instance.extents.x, instance.extents.y];
    elProps.angle = instance.rotationAngle;
    return elProps;
  }

  /**
   * ViewDefinition2d serializes 'baseModel', 'origin', 'extents', and 'rotationAngle'.
   * @inheritdoc
   * @beta
   */
  public static override serialize(props: ViewDefinition2dProps, _iModel: IModelDb): ECSqlRow {
    const inst = super.serialize(props, _iModel);
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    inst.baseModel = resolveNavProp(props.baseModel, props.baseModelId);
    inst.origin = props.origin;
    inst.extents = props.delta;
    inst.rotationAngle = props.angle;
    return inst;
  }

  protected override collectReferenceIds(referenceIds: EntityReferenceSet): void {
    super.collectReferenceIds(referenceIds);
    referenceIds.addElement(this.baseModelId);
  }

  /** Provides access to optional detail settings for this view. */
  public get details(): ViewDetails { return this._details; }

  /** Load this view's DisplayStyle2d from the IModelDb. */
  public loadDisplayStyle2d(): DisplayStyle2d { return this.iModel.elements.getElement<DisplayStyle2d>(this.displayStyleId); }
}

/** Defines a view of a [[DrawingModel]].
 * @public @preview
 */
export class DrawingViewDefinition extends ViewDefinition2d {
  public static override get className(): string { return "DrawingViewDefinition"; }

  protected constructor(props: ViewDefinition2dProps, iModel: IModelDb) {
    super(props, iModel);
  }

  /** Create a DrawingViewDefinition
   * @param iModelDb The iModel
   * @param definitionModelId The [[DefinitionModel]]
   * @param name The name/CodeValue of the view
   * @param baseModelId The base [[DrawingModel]]
   * @param categorySelectorId The [[CategorySelector]] that this view should use
   * @param displayStyleId The [[DisplayStyle2d]] that this view should use
   * @param range Defines the view origin and extents
   * @throws [[IModelError]] if there is a problem creating the element.
   */
  public static create(iModelDb: IModelDb, definitionModelId: Id64String, name: string, baseModelId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range2d): DrawingViewDefinition {
    const viewDefinitionProps: ViewDefinition2dProps = {
      classFullName: this.classFullName,
      model: definitionModelId,
      code: this.createCode(iModelDb, definitionModelId, name),
      /* eslint-disable @typescript-eslint/no-deprecated -- required by ViewDefinition2dProps until removal */
      baseModelId,
      categorySelectorId,
      displayStyleId,
      /* eslint-enable @typescript-eslint/no-deprecated */
      origin: { x: range.low.x, y: range.low.y },
      delta: range.diagonal(),
      angle: 0,
    };
    return new DrawingViewDefinition(viewDefinitionProps, iModelDb);
  }

  /** Construct a DrawingViewDefinition from its JSON representation. */
  public static fromJSON(props: Omit<ViewDefinition2dProps, "classFullName">, iModel: IModelDb) {
    return new DrawingViewDefinition({ ...props, classFullName: this.classFullName }, iModel);
  }

  /** Insert a DrawingViewDefinition
   * @param iModelDb Insert into this iModel
   * @param definitionModelId Insert the new DrawingViewDefinition into this [[DefinitionModel]]
   * @param name The name/CodeValue of the view
   * @param baseModelId The base [[DrawingModel]]
   * @param categorySelectorId The [[CategorySelector]] that this view should use
   * @param displayStyleId The [[DisplayStyle2d]] that this view should use
   * @param range Defines the view origin and extents
   * @throws [[IModelError]] if there is an insert problem.
   * @beta
   */
  public static insert(txn: EditTxn, definitionModelId: Id64String, name: string, baseModelId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range2d): Id64String;
  /** @deprecated in 5.9.0 - might be removed in next major version. Use DrawingViewDefinition.insert(txn, ...) instead. */
  public static insert(iModelDb: IModelDb, definitionModelId: Id64String, name: string, baseModelId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range2d): Id64String;
  public static insert(txnOrDb: EditTxn | IModelDb, definitionModelId: Id64String, name: string, baseModelId: Id64String, categorySelectorId: Id64String, displayStyleId: Id64String, range: Range2d): Id64String {
    const txn = txnOrDb instanceof EditTxn ? txnOrDb : txnOrDb[_implicitTxn];
    const viewDefinition = this.create(txn.iModel, definitionModelId, name, baseModelId, categorySelectorId, displayStyleId, range);
    return viewDefinition.insert(txn);
  }
}

/** Arguments to be passed in to [[SheetViewDefinition.create]]
 * @public
*/
export interface CreateSheetViewDefinitionArgs {
  /** The iModel in which the sheet view will be created. */
  iModel: IModelDb;
  /** The  Id of the [[DefinitionModel]] into which the sheet view will be inserted. */
  definitionModelId: Id64String;
  /** The name to use as the view's Code value. */
  name: string;
  /** The Id of the sheet model whose contents will be displayed by this view. */
  baseModelId: Id64String;
  /** The [[CategorySelector]] that this view should use. */
  categorySelectorId: Id64String;
  /** The [[DisplayStyle2d]] that this view should use. */
  displayStyleId: Id64String;
  /** Defines the view origin and extents. */
  range: Range2d;
}

/** Defines a view of a [[SheetModel]].
 * @public @preview
 */
export class SheetViewDefinition extends ViewDefinition2d {
  public static override get className(): string { return "SheetViewDefinition"; }

  protected constructor(props: ViewDefinition2dProps, iModel: IModelDb) {
    super(props, iModel);
  }

  /** Create a SheetViewDefinition */
  public static create(args: CreateSheetViewDefinitionArgs): SheetViewDefinition {
    const { baseModelId, categorySelectorId, displayStyleId, range } = args;
    const props: ViewDefinition2dProps = {
      classFullName: this.classFullName,
      model: args.definitionModelId,
      code: this.createCode(args.iModel, args.definitionModelId, args.name),
      /* eslint-disable @typescript-eslint/no-deprecated -- required by ViewDefinition2dProps until removal */
      baseModelId,
      categorySelectorId,
      displayStyleId,
      /* eslint-enable @typescript-eslint/no-deprecated */
      origin: { x: range.low.x, y: range.low.y },
      delta: range.diagonal(),
      angle: 0,
    };

    return new SheetViewDefinition(props, args.iModel);
  }

  /** Insert a SheetViewDefinition into an IModelDb
   * @beta
   */
  public static insert(txn: EditTxn, args: Omit<CreateSheetViewDefinitionArgs, "iModel">): Id64String;
  /** @deprecated in 5.9.0 - might be removed in next major version. Use SheetViewDefinition.insert(txn, ...) instead. */
  public static insert(args: CreateSheetViewDefinitionArgs): Id64String;
  public static insert(txnOrArgs: EditTxn | CreateSheetViewDefinitionArgs, args?: Omit<CreateSheetViewDefinitionArgs, "iModel">): Id64String {
    const txn = txnOrArgs instanceof EditTxn ? txnOrArgs : txnOrArgs.iModel[_implicitTxn];
    const createArgs = txnOrArgs instanceof EditTxn ? { ...(args as Omit<CreateSheetViewDefinitionArgs, "iModel">), iModel: txn.iModel } : txnOrArgs;
    const view = this.create(createArgs);
    return view.insert(txn);
  }

  /** Create a SheetViewDefinition from JSON props */
  public static fromJSON(props: Omit<ViewDefinition2dProps, "classFullName">, iModel: IModelDb): SheetViewDefinition {
    return new SheetViewDefinition({ ...props, classFullName: this.classFullName }, iModel);
  }
}

/** A ViewDefinition used to display a 2d template model.
 * @internal
 */
export class TemplateViewDefinition2d extends ViewDefinition2d {
  public static override get className(): string { return "TemplateViewDefinition2d"; }
}

/** A ViewDefinition used to display a 3d template model.
 * @internal
 */
export class TemplateViewDefinition3d extends ViewDefinition3d {
  public static override get className(): string { return "TemplateViewDefinition3d"; }
}

/** An auxiliary coordinate system element. Auxiliary coordinate systems can be used by views to show
 * coordinate information in different units and/or orientations.
 * @public @preview
 */
export abstract class AuxCoordSystem extends DefinitionElement {
  public static override get className(): string { return "AuxCoordSystem"; }
  public type?: number;
  public description?: string;
  public constructor(props: AuxCoordSystemProps, iModel: IModelDb) {
    super(props, iModel);
    this.type = props.type;
    this.description = props.description;
  }
}

/** A 2d auxiliary coordinate system.
 * @public @preview
 */
export class AuxCoordSystem2d extends AuxCoordSystem {
  public static override get className(): string { return "AuxCoordSystem2d"; }
  public origin?: Point2d;
  public angle?: number;
  public constructor(props: AuxCoordSystem2dProps, iModel: IModelDb) {
    super(props, iModel);
    this.origin = props.origin ? Point2d.fromJSON(props.origin) : undefined;
    this.angle = props.angle ? Angle.fromJSON(props.angle).degrees : undefined;
  }

  /** Create a Code for a AuxCoordSystem2d element given a name that is meant to be unique within the scope of the specified DefinitionModel.
   * @param iModel  The IModelDb
   * @param scopeModelId The Id of the DefinitionModel that contains the AuxCoordSystem2d element and provides the scope for its name.
   * @param codeValue The AuxCoordSystem2d name
   */
  public static createCode(iModel: IModelDb, scopeModelId: CodeScopeProps, codeValue: string): Code {
    const codeSpec: CodeSpec = iModel.codeSpecs.getByName(BisCodeSpec.auxCoordSystem2d);
    return new Code({ spec: codeSpec.id, scope: scopeModelId, value: codeValue });
  }
}

/** A 3d auxiliary coordinate system.
 * @public @preview
 */
export class AuxCoordSystem3d extends AuxCoordSystem {
  public static override get className(): string { return "AuxCoordSystem3d"; }
  public origin?: Point3d;
  public yaw?: number;
  public pitch?: number;
  public roll?: number;
  public constructor(props: AuxCoordSystem3dProps, iModel: IModelDb) {
    super(props, iModel);
    this.origin = props.origin ? Point3d.fromJSON(props.origin) : undefined;
    this.yaw = props.yaw ? Angle.fromJSON(props.yaw).degrees : undefined;
    this.pitch = props.pitch ? Angle.fromJSON(props.pitch).degrees : undefined;
    this.roll = props.roll ? Angle.fromJSON(props.roll).degrees : undefined;
  }

  /** Create a Code for a AuxCoordSystem3d element given a name that is meant to be unique within the scope of the specified DefinitionModel.
   * @param iModel  The IModelDb
   * @param scopeModelId The Id of the DefinitionModel that contains the AuxCoordSystem3d element and provides the scope for its name.
   * @param codeValue The AuxCoordSystem3d name
   */
  public static createCode(iModel: IModelDb, scopeModelId: CodeScopeProps, codeValue: string): Code {
    const codeSpec: CodeSpec = iModel.codeSpecs.getByName(BisCodeSpec.auxCoordSystem3d);
    return new Code({ spec: codeSpec.id, scope: scopeModelId, value: codeValue });
  }
}

/** A spatial auxiliary coordinate system.
 * @public @preview
 */
export class AuxCoordSystemSpatial extends AuxCoordSystem3d {
  public static override get className(): string { return "AuxCoordSystemSpatial"; }
  /** Create a Code for a AuxCoordSystemSpatial element given a name that is meant to be unique within the scope of the specified DefinitionModel.
   * @param iModel  The IModelDb
   * @param scopeModelId The Id of the DefinitionModel that contains the AuxCoordSystemSpatial element and provides the scope for its name.
   * @param codeValue The AuxCoordSystemSpatial name
   */
  public static override createCode(iModel: IModelDb, scopeModelId: CodeScopeProps, codeValue: string): Code {
    const codeSpec: CodeSpec = iModel.codeSpecs.getByName(BisCodeSpec.auxCoordSystemSpatial);
    return new Code({ spec: codeSpec.id, scope: scopeModelId, value: codeValue });
  }
}

/** Represents an *attachment* of a [[ViewDefinition]] to a [[Sheet]].
 * @public @preview
 */
export class ViewAttachment extends GraphicalElement2d {
  public static override get className(): string { return "ViewAttachment"; }
  public view: RelatedElement;
  public constructor(props: ViewAttachmentProps, iModel: IModelDb) {
    super(props, iModel);
    this.view = new RelatedElement(props.view);
    // ###NOTE: scale, displayPriority, and clipping vectors are stored in ViewAttachmentProps.jsonProperties.
  }
  protected override collectReferenceIds(referenceIds: EntityReferenceSet): void {
    super.collectReferenceIds(referenceIds);
    referenceIds.addElement(this.view.id);
  }
}

/** The position in space of a Light.
 * @internal
 */
export class LightLocation extends SpatialLocationElement {
  public static override get className(): string { return "LightLocation"; }
  /** Whether this light is currently turned on. */
  public enabled?: boolean;

  protected constructor(props: LightLocationProps, iModel: IModelDb) {
    super(props, iModel);
    this.enabled = props.enabled;
  }
}
