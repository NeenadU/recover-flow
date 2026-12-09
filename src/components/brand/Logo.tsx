import React from 'react';

interface LogoProps {
  className?: string;
  size?: 'sm' | 'md' | 'lg';
  showTagline?: boolean;
  light?: boolean;
}

export const Logo: React.FC<LogoProps> = ({
  className = '',
  size = 'md',
  showTagline = false,
  light = false,
}) => {
  const iconDimensions = {
    sm: 'w-7 h-7',
    md: 'w-9 h-9',
    lg: 'w-11 h-11',
  }[size];

  const textSize = {
    sm: 'text-lg',
    md: 'text-xl',
    lg: 'text-2xl',
  }[size];

  return (
    <div className={`flex items-center gap-2.5 ${className}`}>
      <div className={`relative flex items-center justify-center rounded-xl bg-gradient-to-tr from-blue-600 via-blue-500 to-emerald-400 p-2 shadow-md shadow-blue-500/20 text-white ${iconDimensions}`}>
        <svg viewBox="0 0 24 24" fill="none" className="w-full h-full stroke-current stroke-2 stroke-linecap-round stroke-linejoin-round">
          {/* Dynamic flow loop with subtle rupee styling */}
          <path d="M16 3H8a5 5 0 0 0-5 5v0a5 5 0 0 0 5 5h8a5 5 0 0 1 5 5v0a5 5 0 0 1-5 5H8" />
          <path d="M7 7h10" />
          <path d="M7 11h7" />
        </svg>
      </div>

      <div className="flex flex-col leading-tight">
        <div className="flex items-center font-bold tracking-tight">
          <span className={`${textSize} ${light ? 'text-white' : 'text-slate-900'}`}>
            Recover
          </span>
          <span className={`${textSize} text-blue-600`}>Flow</span>
          <span className="ml-1 rounded px-1.5 py-0.5 text-[10px] font-semibold bg-emerald-100 text-emerald-800 tracking-wider uppercase">
            SMB
          </span>
        </div>
        {showTagline && (
          <span className={`text-xs ${light ? 'text-slate-400' : 'text-slate-500'}`}>
            Accounts Receivable & Recovery
          </span>
        )}
      </div>
    </div>
  );
};
