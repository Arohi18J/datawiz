# Oracle HDL cheat sheet
- Files: `<Object>.dat`, pipe-delimited, UTF-8, `METADATA|Obj|attr…` then `MERGE|Obj|…` (`DELETE` also exists). Dates `YYYY/MM/DD`. Escape `|` with `\|`. Zip all .dat files.
- Keys: `SourceSystemOwner` + `SourceSystemId` (preferred); referencing a parent uses `ParentId(SourceSystemId)`.
- Worker hierarchy: Worker → PersonName, PersonEmail, PersonPhone, PersonAddress, PersonNationalIdentifier, PersonLegislativeData, WorkRelationship → WorkTerms → Assignment (+ AssignmentSupervisor).
- Load order: Location → Grade → Job / Department(Organization) → Position → Worker → Salary, ElementEntry, PersonalPaymentMethod, ExternalBankAccount.
- REST (24B+): `POST /hcmRestApi/resources/11.13.18.05/dataLoadDataSets/action/uploadFile` {content: base64, fileName} → contentId; `POST …/action/createFileDataSet` {contentId, …} → RequestId; `GET …/dataLoadDataSets/{RequestId}` (+ child business objects and messages; verify the child names against the pod's REST describe). 25A+ needs the privilege `HRC_CREATE_FILE_DATA_SET_USING_REST_PRIV`.
- SOAP: upload to UCM (`/idcws/GenericSoapPort`, security group `FAFusionImportExport`, account `hcm$/dataloader$/import$`) → `HCMDataLoader.importAndLoadData(ContentId, Parameters)` → ProcessId → `getDataSetStatus`. The WSDL is `/hcmService/HCMDataLoader?wsdl` (path varies by release; verify).
