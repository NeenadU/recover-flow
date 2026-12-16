import React from 'react';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { FileSpreadsheet } from 'lucide-react';
import { GuidedImportWizard } from '@/components/import/GuidedImportWizard';
import { SupportedImportType } from '@/lib/spreadsheet/mappers';

interface CsvImportModalProps {
  isOpen: boolean;
  onClose: () => void;
  type: SupportedImportType;
  defaultSource?: 'excel' | 'tally_file';
  onSuccess: () => void;
}

export const CsvImportModal: React.FC<CsvImportModalProps> = ({
  isOpen,
  onClose,
  type,
  defaultSource = 'excel',
  onSuccess,
}) => {
  return (
    <Dialog open={isOpen} onOpenChange={onClose}>
      <DialogContent className="max-w-3xl bg-white rounded-2xl p-6 border-slate-200 max-h-[92vh] overflow-y-auto">
        <DialogHeader className="border-b border-slate-100 pb-3">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center shrink-0">
              <FileSpreadsheet className="w-5 h-5" />
            </div>
            <div>
              <DialogTitle className="text-base font-bold text-slate-900">
                Guided Excel &amp; CSV Import
              </DialogTitle>
              <DialogDescription className="text-xs text-slate-500">
                Import .xlsx, .xls, .csv, or TallyPrime export spreadsheets with validation and duplicate protection
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <GuidedImportWizard
          defaultImportType={type}
          defaultSource={defaultSource}
          compact
          onComplete={onSuccess}
        />
      </DialogContent>
    </Dialog>
  );
};
