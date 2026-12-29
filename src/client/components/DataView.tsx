import React, { useState } from "react";
import type { DataModelState } from "../../shared/types";

interface DataViewProps {
  dataModel: DataModelState;
}

const MAX_FIELDS = 12;

export const DataView: React.FC<DataViewProps> = ({ dataModel }) => {
  const [showTech, setShowTech] = useState(false);

  if (!dataModel.available || dataModel.entities.length === 0) {
    return (
      <div className="empty-canvas">
        <div className="empty-title">No stored information found yet</div>
        <p className="empty-sub">
          When the project defines what it stores, for example with Prisma, Drizzle or SQL, it appears here with its links.
        </p>
      </div>
    );
  }

  const nameOf = (target: string) =>
    showTech ? target : dataModel.entities.find((e) => e.name === target)?.friendlyName ?? target;

  return (
    <div className="data-container">
      <div className="data-toolbar">
        <span>{dataModel.entities.length} {dataModel.entities.length === 1 ? "kind" : "kinds"} of information</span>
        <button type="button" className="btn" aria-pressed={showTech} onClick={() => setShowTech((v) => !v)}>
          Technical names
        </button>
      </div>

      {dataModel.entities.map((entity) => (
        <article key={entity.id} className="record data-card">
          <div className="record-head">
            <h2 className="data-card-title">{showTech ? entity.name : entity.friendlyName}</h2>
            {entity.recentlyChanged && <span className="changed-mark">Changed</span>}
          </div>

          {entity.fields.length > 0 && (
            <ul className="data-fields">
              {entity.fields.slice(0, MAX_FIELDS).map((field) => (
                <li key={field.name} className="data-field">
                  <span>{showTech ? field.name : field.friendlyName}</span>
                  {showTech ? <span className="data-field-type">{field.type}</span>
                    : field.isRelation ? <span className="data-field-role">Link</span>
                    : field.isKey ? <span className="data-field-role">Unique key</span> : null}
                </li>
              ))}
            </ul>
          )}
          {entity.fields.length > MAX_FIELDS && <p>And {entity.fields.length - MAX_FIELDS} more</p>}

          {entity.relations.length > 0 && (
            <p className="record-links">
              Linked to {[...new Set(entity.relations.map((rel) => nameOf(rel.target)))].join(", ")}
            </p>
          )}
        </article>
      ))}
    </div>
  );
};
