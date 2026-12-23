import React, { useState } from "react";
import { motion } from "motion/react";
import { ArrowRight, Database, KeyRound, Link2 } from "lucide-react";
import type { DataModelState } from "../../shared/types";

interface DataViewProps {
  dataModel: DataModelState;
}

export const DataView: React.FC<DataViewProps> = ({ dataModel }) => {
  const [showTech, setShowTech] = useState(false);

  if (!dataModel.available || dataModel.entities.length === 0) {
    return (
      <div className="empty-canvas">
        <div className="empty-ring">
          <Database size={20} />
        </div>
        <div className="empty-title">No data models detected yet</div>
        <div className="empty-sub">
          When your project defines Prisma models, Drizzle tables, or SQL schemas, they will appear here with their fields and links.
        </div>
      </div>
    );
  }

  return (
    <div className="data-container">
      <div className="data-toolbar">
        <span className="data-count">
          {dataModel.entities.length} data table{dataModel.entities.length === 1 ? "" : "s"}
        </span>
        <button
          type="button"
          className={`scale-btn ${showTech ? "active" : ""}`}
          onClick={() => setShowTech((v) => !v)}
        >
          {showTech ? "Showing types" : "Plain names"}
        </button>
      </div>

      <div className="data-list">
        {dataModel.entities.map((entity, idx) => (
          <motion.div
            key={entity.id}
            className={`data-card ${entity.recentlyChanged ? "changed" : ""}`}
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.3, delay: idx * 0.05, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="data-card-head">
              <div className="data-card-title-wrap">
                <Database size={14} className="data-card-icon" />
                <span className="data-card-title">{entity.friendlyName}</span>
                {showTech && <span className="data-tech-name">{entity.name}</span>}
              </div>
              {entity.recentlyChanged && <span className="bp-chip building">Updated</span>}
            </div>

            {entity.fields.length > 0 && (
              <div className="data-fields">
                {entity.fields.slice(0, 8).map((field) => (
                  <div key={field.name} className={`data-field-pill ${field.isRelation ? "rel" : ""}`}>
                    {field.isKey && <KeyRound size={10} />}
                    {field.isRelation && <Link2 size={10} />}
                    <span>{showTech ? field.name : field.friendlyName}</span>
                    {showTech && <span className="data-field-type">{field.type}</span>}
                  </div>
                ))}
              </div>
            )}

            {entity.relations.length > 0 && (
              <div className="data-relations">
                {entity.relations.slice(0, 4).map((rel) => (
                  <span key={`${rel.field}-${rel.target}`} className="data-rel-chip">
                    <span>Links to</span>
                    <ArrowRight size={10} />
                    <strong>{rel.target}</strong>
                  </span>
                ))}
              </div>
            )}
          </motion.div>
        ))}
      </div>
    </div>
  );
};
